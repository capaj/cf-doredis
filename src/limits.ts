import type { Meter } from "./meter.js";

const PREFIX = "cf-doredis:limit:v1:";
const COUNTER = PREFIX + "k:";
const EXPIRY = PREFIX + "t:";
const WIDTH = 16;
const MAX_KEY_BYTES = 1500;

type Storage = {
  kv: SyncKvStorage;
  put(entries: Record<string, unknown>, options: {allowUnconfirmed: true}): Promise<void>;
  sync(): Promise<void>;
};
type Counter = { used: number; reset: number };
type LimitRow = { type: "string"; expire_at: number; used: number };
export type LimitCheck =
  | { mode: "increment"; counter: LimitRow }
  | { mode: "start" | "replaceExpiredSql"; counter?: never };
export type LimitWrite = LimitCheck["mode"] | "confirm";
const encode = (key: Uint8Array) => btoa(String.fromCharCode(...key));
const decode = (id: string) => Uint8Array.from(atob(id), c => c.charCodeAt(0));
const marker = (id: string, reset: number) => EXPIRY + String(reset).padStart(WIDTH, "0") + id;
const deadline = (name: string) => Number(name.slice(EXPIRY.length, EXPIRY.length + WIDTH));

export class FastLimits {
  #active = true;
  #pending: Promise<void>[] = [];
  #confirm = false;

  constructor(private readonly storage: Storage, private readonly meter?: Meter) {}

  supports(key: Uint8Array) { return key.length <= MAX_KEY_BYTES; }

  get(key: Uint8Array): LimitRow | undefined {
    if (!this.#active || !this.supports(key)) return;
    if (this.meter) this.meter.kvReads++;
    const value = this.storage.kv.get<Counter>(COUNTER + encode(key));
    if (value) return { type: "string", expire_at: value.reset, used: value.used };
  }

  put(key: Uint8Array, used: number, reset: number, mode: LimitWrite) {
    const id = encode(key);
    const name = COUNTER + id;
    const value = { used, reset };
    this.#active = true;
    if (mode === "confirm" || mode === "replaceExpiredSql") {
      this.storage.kv.put(name, value);
      if (mode === "replaceExpiredSql") this.storage.kv.put(marker(id, reset), true);
    } else {
      const pairs: Record<string, Counter | true> = { [name]: value };
      if (mode === "start") pairs[marker(id, reset)] = true;
      this.#pending.push(this.storage.put(pairs, { allowUnconfirmed: true }));
    }
    if (this.meter) this.meter.kvWrites += mode === "start" || mode === "replaceExpiredSql" ? 2 : 1;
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

  remove(key: Uint8Array, reset: number) {
    const id = encode(key);
    this.#delete(COUNTER + id);
    this.#delete(marker(id, reset));
  }

  *entries(after?: string, limit?: number) {
    if (!this.#active) return;
    const options: SyncKvListOptions = { prefix: COUNTER };
    if (after !== undefined) options.startAfter = after;
    if (limit !== undefined) options.limit = limit;
    for (const [position, value] of this.storage.kv.list<Counter>(options)) {
      if (this.meter) this.meter.kvReads++;
      yield { position, key: decode(position.slice(COUNTER.length)), type: "string", expire_at: value.reset };
    }
  }

  isCursor(value: unknown): value is string {
    return typeof value === "string" && value.startsWith(COUNTER);
  }

  nextExpiry() {
    for (const [name] of this.storage.kv.list({ prefix: EXPIRY, limit: 1 })) {
      if (this.meter) this.meter.kvReads++;
      this.#active = true;
      return deadline(name);
    }
    this.#active = false;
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
      const key = COUNTER + name.slice(EXPIRY.length + WIDTH);
      if (this.meter) this.meter.kvReads++;
      if (this.storage.kv.get<Counter>(key)?.reset === deadline(name)) this.#delete(key);
      this.#delete(name);
    }
    return due.length;
  }

  clear() {
    while (this.#active) {
      const entries = Array.from(this.storage.kv.list({ prefix: PREFIX, limit: 128 }));
      if (this.meter) this.meter.kvReads += entries.length;
      for (const [key] of entries) this.#delete(key);
      if (entries.length < 128) this.#active = false;
    }
  }
}
