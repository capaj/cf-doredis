import { MAX_REQUEST_BYTES } from "../sdk/limits";
import { DurableObject, RpcTarget } from "cloudflare:workers";
import { executeBatch } from "./rpc";
import { Store } from "./store";
import { SessionExecutor } from "./session";
import { Expiry, GC_BATCH } from "./expiry";
import { handleRest } from "./rest";
import { Meter } from "./meter";
import { encodeUtf8, type Reply } from "./types";
import type { MetaLayout, SqlStorage } from "./schema";
import { deserialize, stringify, RedisError, type Call } from "../sdk/protocol";
import {
  getOrSetCall, rateLimitCall, loadCache,
  type GetOrSetOptions, type RateLimitOptions, type RateLimitResult,
} from "../sdk/native";

type CacheValue = string | number | boolean | null | Uint8Array | object;

function nativeResult(reply: Reply): unknown {
  switch (reply.kind) {
    case "array": return reply.value.map(nativeResult);
    case "bulk": return reply.value;
    case "integer": return Number(reply.value);
    case "error": throw new RedisError(reply.value);
    default: throw new Error("Unexpected native reply");
  }
}

export interface Env {
  DATABASE: DurableObjectNamespace;
  RADISH_AUTH_TOKEN?: string;
  RADISH_DATABASE_TOKENS?: string;
  RADISH_METRICS?: string;
  RADISH_META_LAYOUT?: MetaLayout;
}

class RedisSession extends RpcTarget {
  readonly #db: RedisDO;

  constructor(db: RedisDO) {
    super();
    this.#db = db;
  }

  execute(payload: Uint8Array, transaction: boolean) {
    return executeBatch(this.#db, payload, transaction);
  }

  rateLimit(...args: Parameters<RedisDO["rateLimit"]>) {
    return this.#db.rateLimit(...args);
  }

  getOrSet(...args: Parameters<RedisDO["getOrSet"]>) {
    return this.#db.getOrSet(...args);
  }
}

export class RedisDO extends DurableObject<Env> {
  readonly meter: Meter | undefined;
  readonly store: Store;
  readonly expiry: Expiry;
  readonly executor: SessionExecutor;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    if (env.RADISH_METRICS === "1") this.meter = new Meter();
    const storage = ctx.storage;
    const raw = storage.sql as unknown as SqlStorage;
    const sql = this.meter?.wrap(raw) ?? raw;
    this.store = new Store(sql, Date.now, false, env.RADISH_META_LAYOUT);
    this.expiry = new Expiry(this.store, storage, this.meter);
    this.executor = new SessionExecutor({
      sql,
      store: this.store,
      bucket: null,
      peers: () => ctx.getWebSockets(),
      atomically: (run) => storage.transactionSync(run),
      beforeReply: () => this.expiry.flush(),
    });
    ctx.blockConcurrencyWhile(() => this.expiry.load());
  }

  openSession() {
    if (this.meter) this.meter.rpcSessions++;
    return new RedisSession(this);
  }

  async #native(call: Call) {
    const argv = call.args.map(arg => arg instanceof Uint8Array ? arg : encodeUtf8(stringify(arg)));
    const result = this.executor.request([argv], Date.now(), false);
    await this.expiry.flush();
    return deserialize(call, nativeResult(result.kind === "array" ? result.value[0]! : result), true);
  }

  async rateLimit(key: string | Uint8Array, options: RateLimitOptions): Promise<RateLimitResult> {
    return await this.#native(rateLimitCall(key, options)) as RateLimitResult;
  }

  async getOrSet(
    key: string | Uint8Array,
    value: CacheValue | (() => CacheValue | Promise<CacheValue>),
    options: GetOrSetOptions = {},
  ): Promise<CacheValue> {
    if (typeof value !== "function") return this.#native(getOrSetCall(key, value, options)) as Promise<CacheValue>;
    const bytes = typeof key === "string" ? encodeUtf8(key) : key;
    return loadCache(key, () => value(), options,
      (args, binary) => this.#native({args, binary}), undefined,
      ms => this.executor.fills.wait(bytes, ms)) as Promise<CacheValue>;
  }

  override async fetch(req: Request) {
    const path = new URL(req.url).pathname;
    if (path === "/_metrics" && this.meter) {
      return Response.json({
        ...this.meter,
        layout: this.store.meta.integer ? "integer" : "blob",
        bytes: this.store.databaseBytes(),
        scheduled: await this.ctx.storage.getAlarm(),
      }, {headers: {"cache-control": "no-store"}});
    }
    if (path === "/connect") {
      if (req.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
        return new Response("WebSocket required", {status:426});
      }
      const { 0: client, 1: peer } = new WebSocketPair();
      this.ctx.acceptWebSocket(peer);
      this.executor.open(peer);
      if (this.meter) this.meter.connections++;
      await this.expiry.flush();
      const headers = new Headers();
      if (req.headers.get("Sec-WebSocket-Protocol")?.split(/, */).includes("radish")) {
        headers.set("Sec-WebSocket-Protocol", "radish");
      }
      return new Response(null, {status:101, webSocket:client, headers});
    }
    const start = Date.now();
    if (this.meter) this.meter.rest++;
    try {
      return await handleRest(req, this.executor);
    } finally {
      await this.expiry.flush();
      if (this.meter) this.meter.handlerMs += Date.now() - start;
    }
  }

  override async webSocketMessage(peer: WebSocket, message: string | ArrayBuffer) {
    const start = Date.now();
    if (this.meter) this.meter.messages++;
    const bytes = typeof message === "string" ? encodeUtf8(message) : new Uint8Array(message);
    if (bytes.length > MAX_REQUEST_BYTES) {
      peer.close(1009, "Frame exceeds 8 MiB");
      return;
    }
    await this.executor.message(peer, bytes, start);
    if (this.meter) this.meter.handlerMs += Date.now() - start;
  }

  override webSocketClose(peer: WebSocket, code: number) {
    this.executor.close(peer);
    if (code !== 1006 && peer.readyState !== WebSocket.CLOSED) peer.close();
  }

  override webSocketError(peer: WebSocket) {
    this.executor.close(peer);
  }

  override async alarm() {
    if (this.meter) this.meter.alarms++;
    this.ctx.storage.transactionSync(() => this.store.sweep(Date.now(), GC_BATCH));
    await this.expiry.fired();
  }
}
