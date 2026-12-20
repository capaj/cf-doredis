import type { Meter } from "./meter.js";

// Preserve the original counter keys so a cache fill can never shadow a live limit.
const PREFIX = "cf-doredis:limit:v1:";
const DATA = PREFIX + "k:";
const EXPIRY = PREFIX + "t:";
const WIDTH = 16;
const MAX_KEY_BYTES = 1500;

type Storage = {
  kv: SyncKvStorage;
  put(entries: Record<string, unknown>, options: {allowUnconfirmed: true}): Promise<void>;
  sync(): Promise<void>;
};
type Counter = { used: number; reset: number; value?: never };
export type FastValue = Counter | { value: Uint8Array; reset: number | null; used?: never };
export type CacheWrite = "start" | "replaceExpiredSql";
export type CacheCheck = { mode: "hit"; value: Uint8Array } | { mode: CacheWrite };
export type LimitCheck =
  | { mode: "increment"; counter: Counter }
  | { mode: CacheWrite; counter?: never };
export type FastWrite = LimitCheck["mode"] | "confirm";
const encode = (key: Uint8Array) => btoa(String.fromCharCode(...key));
const decode = (id: string) => Uint8Array.from(atob(id), c => c.charCodeAt(0));
const marker = (id: string, reset: number) => EXPIRY + String(reset).padStart(WIDTH, "0") + id;
const deadline = (name: string) => Number(name.slice(EXPIRY.length, EXPIRY.length + WIDTH));

export class FastStrings {
  #active = true;
  #pending: Promise<void>[] = [];
  #confirm = false;

  constructor(private readonly storage: Storage, private readonly meter?: Meter) {}

  supports(key: Uint8Array) { return key.length <= MAX_KEY_BYTES; }

  get(key: Uint8Array): FastValue | undefined {
    if (!this.#active || !this.supports(key)) return;
    if (this.meter) this.meter.kvReads++;
    return this.storage.kv.get<FastValue>(DATA + encode(key));
  }

  put(key: Uint8Array, value: FastValue, mode: FastWrite) {
    const id = encode(key);
    const name = DATA + id;
    const expiry = (mode === "start" || mode === "replaceExpiredSql") && value.reset !== null
      ? marker(id, value.reset) : undefined;
    this.#active = true;
    if (mode === "confirm" || mode === "replaceExpiredSql") {
      this.storage.kv.put(name, value);
      if (expiry) this.storage.kv.put(expiry, true);
    } else {
      const pairs: Record<string, FastValue | true> = { [name]: value };
      if (expiry) pairs[expiry] = true;
      this.#pending.push(this.storage.put(pairs, { allowUnconfirmed: true }));
    }
    if (this.meter) this.meter.kvWrites += expiry ? 2 : 1;
  }

  confirmOnFlush() { this.#confirm = true; }

  drain() {
    const pending = this.#pending;
    if (this.#confirm) pending.push(this.storage.sync());
    if (!pending.length) return;
    this.#confirm = false;
    this.#pending = [];
    return Promise.all(pending);
  }

  #delete(name: string) {
    if (this.storage.kv.delete(name) && this.meter) this.meter.kvWrites++;
  }

  remove(key: Uint8Array, reset: number | null) {
    const id = encode(key);
    this.#delete(DATA + id);
    if (reset !== null) this.#delete(marker(id, reset));
  }

  *entries(after?: string, limit?: number) {
    if (!this.#active) return;
    const options: SyncKvListOptions = { prefix: DATA };
    if (after !== undefined) options.startAfter = after;
    if (limit !== undefined) options.limit = limit;
    for (const [position, value] of this.storage.kv.list<FastValue>(options)) {
      if (this.meter) this.meter.kvReads++;
      yield { position, key: decode(position.slice(DATA.length)), type: "string", expire_at: value.reset };
    }
  }

  isCursor(value: unknown): value is string {
    return typeof value === "string" && value.startsWith(DATA);
  }

  nextExpiry() {
    for (const [name] of this.storage.kv.list({ prefix: EXPIRY, limit: 1 })) {
      if (this.meter) this.meter.kvReads++;
      this.#active = true;
      return deadline(name);
    }
    this.#active = false;
    for (const _ of this.storage.kv.list({ prefix: DATA, limit: 1 })) {
      if (this.meter) this.meter.kvReads++;
      this.#active = true;
    }
    return null;
  }

  sweep(now: number, limit: number) {
    if (!this.#active || !limit) return 0;
    const due: string[] = [];
    for (const [name] of this.storage.kv.list({ prefix: EXPIRY, limit: Math.min(limit, 0x7fffffff) })) {
      if (this.meter) this.meter.kvReads++;
      if (deadline(name) > now) break;
      due.push(name);
    }
    for (const name of due) {
      const key = DATA + name.slice(EXPIRY.length + WIDTH);
      if (this.meter) this.meter.kvReads++;
      if (this.storage.kv.get<FastValue>(key)?.reset === deadline(name)) this.#delete(key);
      this.#delete(name);
    }
    return due.length;
  }

  clear() {
    while (this.#active) {
      const keys = Array.from(this.storage.kv.list({ prefix: PREFIX, limit: 128 }), ([key]) => key);
      if (this.meter) this.meter.kvReads += keys.length;
      for (const key of keys) this.#delete(key);
      if (keys.length < 128) this.#active = false;
    }
  }
}
