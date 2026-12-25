import { DurableObject, RpcTarget } from "cloudflare:workers";
import { executeBatch } from "./rpc.js";
import { Store } from "./store.js";
import { FastStrings } from "./fast-strings.js";
import { Executor, type ExecutorHost } from "./executor.js";
import { Expiry, GC_BATCH } from "./expiry.js";
import { Meter } from "./meter.js";
import { encodeUtf8 } from "./types.js";
import type { MetaLayout, SqlStorage } from "./schema.js";
import { argumentsFor, deserialize, RedisError, type Call } from "../sdk/protocol.js";
import {
  getOrSetCall, rateLimitCall, loadCache,
  type GetOrSetOptions, type RateLimitOptions, type RateLimitResult,
} from "../sdk/native.js";

type CacheValue = string | number | boolean | null | Uint8Array | object;

export interface Env {
  DOREDIS_METRICS?: string;
  DOREDIS_META_LAYOUT?: MetaLayout;
  RADISH_METRICS?: string;
  RADISH_META_LAYOUT?: MetaLayout;
}

class RedisSession extends RpcTarget {
  readonly #db: RedisDO;

  constructor(db: RedisDO) {
    super();
    this.#db = db;
  }

  execute(commands: Uint8Array[][], transaction: boolean) {
    return executeBatch(this.#db, commands, transaction);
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
  readonly executor: Executor;

  constructor(
    ctx: DurableObjectState,
    env: Env,
    create: (host: ExecutorHost, expiry: Expiry) => Executor = host => new Executor(host),
  ) {
    super(ctx, env);
    if ((env.DOREDIS_METRICS ?? env.RADISH_METRICS) === "1") this.meter = new Meter();
    const storage = ctx.storage;
    const raw = storage.sql as unknown as SqlStorage;
    const sql = this.meter?.wrap(raw) ?? raw;
    this.store = new Store(sql, Date.now, env.DOREDIS_META_LAYOUT ?? env.RADISH_META_LAYOUT,
      new FastStrings(storage, this.meter));
    this.expiry = new Expiry(this.store, storage, this.meter);
    this.executor = create({
      sql,
      store: this.store,
      atomically: run => storage.transactionSync(run),
    }, this.expiry);
    ctx.blockConcurrencyWhile(() => this.expiry.load());
  }

  openSession() {
    if (this.meter) this.meter.rpcSessions++;
    return new RedisSession(this);
  }

  async #native(call: Call) {
    const argv = argumentsFor(call);
    const result = await executeBatch(this, [argv], false);
    if (!Array.isArray(result)) throw new RedisError(result.error);
    const value = result[0];
    if (value && typeof value === "object" && "error" in value) throw new RedisError(String(value.error));
    return deserialize(call, value, true);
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

  override async alarm() {
    if (this.meter) this.meter.alarms++;
    const { storage } = this.ctx;
    // Only SQL rows need a transaction. Opening one holds replies until everything in this turn is confirmed.
    this.store.sweep(Date.now(), GC_BATCH, run => storage.transactionSync(run));
    await this.expiry.fired();
    await storage.sync();
  }
}
