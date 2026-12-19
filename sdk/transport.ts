import { type Call, decodeFrame, deserialize, encodeCall, packet, RedisError, TransportError } from "./protocol";
import { MAX_REQUEST_BYTES } from "./limits";
import { RpcChannel, type RedisBinding } from "./rpc";

export type BindingOptions = {
  enableAutoPipelining?: boolean;
  automaticDeserialization?: boolean;
  maxBatchSize?: number;
  timeoutMs?: number;
};

export type RedisConfig = BindingOptions & {
  url: string;
  token: string;
  db?: string;
  transport?: "websocket" | "rest";
};

export type BindingConfig = BindingOptions & { binding: RedisBinding };

export type Prepared = Call & { bytes: Uint8Array<ArrayBuffer> };

type Pending = {
  payload: Uint8Array;
  count: number;
  transaction: boolean;
  results: unknown[];
  sent: boolean;
  timer: ReturnType<typeof setTimeout>;
  resolve: (values: unknown[]) => void;
  reject: (error: Error) => void;
};

function authProtocol(token: string): string {
  const latin1 = String.fromCharCode(...new TextEncoder().encode(token));
  return "auth." + btoa(latin1).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

function readBase64(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(readBase64);
  if (typeof v !== "string" || v === "OK") return v;
  const raw = atob(v);
  const bytes = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
  return bytes;
}

export class Transport {
  readonly stats = { connections: 0, messages: 0, commands: 0 };
  readonly maxBytes = MAX_REQUEST_BYTES;
  readonly maxArguments: number;
  readonly #rpc?: RpcChannel;
  readonly #url?: URL;
  readonly #token: string;
  readonly #rest: boolean;
  readonly #timeout: number;
  readonly #automatic: boolean;
  #socket: WebSocket | null = null;
  #pending: Pending[] = [];
  #restTail = Promise.resolve();
  #abort = new AbortController();
  #outstandingBytes = 0;
  #outstandingCount = 0;

  constructor(options: RedisConfig | BindingConfig) {
    this.#rest = !("binding" in options) && options.transport === "rest";
    this.#timeout = options.timeoutMs ?? 10000;
    this.#automatic = options.automaticDeserialization !== false;
    this.#token = "token" in options ? options.token : "";
    this.maxArguments = this.#rest || "binding" in options ? 8192 : Infinity;
    if (!Number.isSafeInteger(this.#timeout) || this.#timeout < 1) throw new RangeError("Invalid timeoutMs");
    if ("binding" in options) {
      this.#rpc = new RpcChannel(options.binding, this.#abort, this.stats, this.#timeout);
      return;
    }
    const url = new URL(options.url);
    if (!["http:", "https:", "ws:", "wss:"].includes(url.protocol)) throw new TypeError("Invalid protocol");
    const secure = url.protocol === "https:" || url.protocol === "wss:";
    url.protocol = this.#rest ? (secure ? "https:" : "http:") : (secure ? "wss:" : "ws:");
    const route = /^\/db\/([A-Za-z0-9._:-]{1,128})(?:\/connect|\/)?$/.exec(url.pathname);
    if (!route && url.pathname !== "/" && url.pathname !== "/connect") throw new TypeError("Invalid endpoint path");
    const query = url.searchParams.get("db");
    const db = options.db ?? route?.[1] ?? query;
    if ((route && db !== route[1]) || (query !== null && db !== query)) throw new TypeError("Conflicting database names");
    url.pathname = this.#rest ? "/" : "/connect";
    if (db !== null) url.searchParams.set("db", db);
    this.#url = url;
  }

  prepare(call: Call): Prepared {
    if (call.args.length > 8192) throw new RangeError("Too many Redis arguments");
    const bytes = encodeCall(call, this.#rest);
    if (bytes.length > this.maxBytes) throw new RangeError("Redis request exceeds transport limit");
    return { ...call, bytes };
  }

  async send(calls: Prepared[], transaction = false): Promise<unknown[]> {
    const count = calls.length;
    if (transaction && calls.reduce((n, call) => n + call.args.length, 0) > this.maxArguments) {
      throw new RangeError("Transaction exceeds transport argument limit");
    }
    const payload = packet(calls.map((call) => call.bytes), this.#rest, transaction && !this.#rpc);
    if (count > 1024 || payload.length > this.maxBytes) throw new RangeError("Batch exceeds transport limit");
    if (this.#outstandingBytes + payload.length > 32 * 1024 * 1024 || this.#outstandingCount + count > 8192) {
      throw new TransportError("Too many outstanding commands", false);
    }
    this.#outstandingBytes += payload.length;
    this.#outstandingCount += count;
    try {
      let results: unknown[];
      if (this.#rpc) {
        results = await this.#rpc.send(payload, count, transaction);
      } else if (this.#rest) {
        const signal = this.#abort.signal;
        const request = this.#restTail.then(() =>
          this.#http(payload, count, transaction, calls.some((c) => c.binary), signal));
        this.#restTail = request.then(() => {}, () => {});
        results = await request;
      } else {
        results = await this.#message(payload, count, transaction);
      }
      return calls.map((call, i) => deserialize(call, results[i], this.#automatic));
    } finally {
      this.#outstandingBytes -= payload.length;
      this.#outstandingCount -= count;
    }
  }

  get signal() { return this.#abort.signal; }

  close(): void {
    if (this.#rpc) return this.#rpc.close();
    this.#abort.abort(new TransportError("Redis client disconnected", false));
    this.#abort = new AbortController();
    this.#disconnect("Redis client disconnected");
  }

  #disconnect(message: string, cause?: unknown): void {
    const ws = this.#socket;
    this.#socket = null;
    for (const p of this.#pending) {
      clearTimeout(p.timer);
      p.reject(new TransportError(message, p.sent, cause));
    }
    this.#pending = [];
    if (ws && ws.readyState < 2) ws.close();
  }

  #open(): WebSocket {
    const protocols = ["radish"];
    if (this.#token) protocols.push(authProtocol(this.#token));
    const ws = new WebSocket(this.#url!.toString(), protocols);
    this.#socket = ws;
    ws.binaryType = "arraybuffer";
    ws.addEventListener("open", () => {
      if (ws !== this.#socket) return;
      this.stats.connections++;
      for (const pending of this.#pending) {
        if (pending.sent) continue;
        if (!this.#write(ws, pending)) break;
      }
    });
    ws.addEventListener("message", (event) => {
      if (ws !== this.#socket) return;
      try {
        if (!(event.data instanceof ArrayBuffer)) throw new Error("Expected binary RESP2");
        for (const value of decodeFrame(new Uint8Array(event.data))) this.#receive(value);
      } catch (cause) {
        this.#disconnect("Invalid WebSocket reply", cause);
      }
    });
    ws.addEventListener("close", (e) => {
      if (ws === this.#socket) this.#disconnect(`WebSocket closed (${e.code})`);
    });
    ws.addEventListener("error", () => {
      if (ws === this.#socket) this.#disconnect("WebSocket failed");
    });
    return ws;
  }

  #message(payload: Uint8Array, count: number, transaction: boolean): Promise<unknown[]> {
    if (this.#socket && this.#socket.readyState >= 2) this.#disconnect("WebSocket closing");
    const ws = this.#socket ?? this.#open();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (ws === this.#socket) this.#disconnect("WebSocket timed out");
      }, this.#timeout);
      const pending = { payload, count, transaction, results: [], sent: false, timer, resolve, reject };
      this.#pending.push(pending);
      if (ws.readyState === 1) this.#write(ws, pending);
    });
  }

  #write(ws: WebSocket, p: Pending): boolean {
    try {
      p.sent = true;
      ws.send(p.payload);
      this.stats.messages++;
      this.stats.commands += p.count;
      return true;
    } catch (cause) {
      this.#disconnect("WebSocket send failed", cause);
      return false;
    }
  }

  #receive(value: unknown): void {
    const p = this.#pending[0];
    if (!p?.sent) throw new Error("Unexpected Redis reply");
    if (value instanceof RedisError && value.message.startsWith("ERR response exceeds")) throw value;
    p.results.push(value);
    if (p.results.length < p.count + (p.transaction ? 2 : 0)) return;
    if (p.transaction && !(value instanceof RedisError) && (!Array.isArray(value) || value.length !== p.count)) {
      throw new Error("Unexpected EXEC response");
    }
    clearTimeout(p.timer);
    this.#pending.shift();
    if (!p.transaction) p.resolve(p.results);
    else if (value instanceof RedisError) p.reject(value);
    else p.resolve(value as unknown[]);
  }

  async #http(body: Uint8Array<ArrayBuffer>, count: number, transaction: boolean, encoded: boolean, signal: AbortSignal) {
    if (signal.aborted) throw new TransportError("Redis client disconnected", false);
    const url = new URL(this.#url!);
    url.pathname = transaction ? "/multi-exec" : count > 1 ? "/pipeline" : "/";
    const abort = new AbortController();
    const cancel = () => abort.abort();
    signal.addEventListener("abort", cancel, { once: true });
    const timer = setTimeout(cancel, this.#timeout);
    try {
      this.stats.messages++;
      this.stats.commands += count;
      const response = await fetch(url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: "Bearer " + this.#token,
          ...(encoded ? { "Upstash-Encoding": "base64" } : {}),
        },
        redirect: "manual",
        signal: abort.signal,
        body,
      });
      if (response.status === 0 || (response.status >= 300 && response.status < 400)) {
        await response.body?.cancel();
        throw new Error("Redis HTTP redirect refused");
      }
      const json = await response.json() as { error?: string } | { error?: string; result?: unknown }[];
      if (!Array.isArray(json) && json.error && response.status < 500) {
        if (json.error.startsWith("ERR response exceeds")) throw new Error(json.error);
        throw new RedisError(json.error);
      }
      if (!response.ok) throw new Error(`Redis HTTP ${response.status}`);
      const messages = Array.isArray(json) ? json : [json];
      if (messages.length !== count) throw new Error("Unexpected reply count");
      return messages.map((message) => {
        if (message.error) return new RedisError(message.error);
        if (!("result" in message)) throw new Error("Invalid Redis response");
        return encoded ? readBase64(message.result) : message.result;
      });
    } catch (cause) {
      if (cause instanceof RedisError) throw cause;
      throw new TransportError("Redis HTTP request failed", true, cause);
    } finally {
      signal.removeEventListener("abort", cancel);
      clearTimeout(timer);
    }
  }
}
