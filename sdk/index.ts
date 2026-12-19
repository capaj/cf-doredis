import {
  getOrSetCall, loadCache, rateLimitCall, type GetOrSetOptions, type RateLimitOptions, type RateLimitResult,
} from "./native";
import { type Call, RedisError, TransportError } from "./protocol";
import type { RedisBinding } from "./rpc";
import { type BindingConfig, type BindingOptions, type Prepared, type RedisConfig, Transport } from "./transport";

export { RedisError, TransportError };
export type { RedisConfig, RedisBinding, BindingOptions, GetOrSetOptions, RateLimitOptions, RateLimitResult };

type Key = string | Uint8Array;
type Integer = number | string;
type Fields = Record<string, unknown>;
type Deadline = { ex?: number; px?: number; exat?: number; pxat?: number };
type ExpireFlag = "nx" | "xx" | "lt" | "gt";
type Condition = ExpireFlag | Uppercase<ExpireFlag>;
export type SetOptions = Deadline & { keepTtl?: boolean; nx?: boolean; xx?: boolean; get?: boolean };
type Score = { score: number; member: unknown };
type ZAddOptions = Partial<Record<ExpireFlag | "ch" | "incr", boolean>>;
type ZRangeOptions = { byScore?: boolean; byLex?: boolean; rev?: boolean; withScores?: boolean } &
  ({ offset: number; count: number } | { offset?: never; count?: never });

function options(values: object): unknown[] {
  return Object.entries(values).flatMap(([key, value]) => {
    if (value === undefined || value === false) return [];
    return value === true ? [key] : [key, value];
  });
}

function pairs(values: Fields): unknown[] {
  return Object.entries(values).flat();
}

const optional = (arg?: string | number) => arg === undefined ? [] : [arg];

abstract class Commands<Chained extends boolean> {
  protected abstract submit<T>(call: Call): Chained extends true ? Pipeline : Promise<T>;

  command<T = unknown>(args: readonly unknown[], opts?: { binary?: boolean }) {
    return this.submit<T>({ args, binary: opts?.binary === true });
  }
  ping(message?: string) { return this.command<string>(["PING", ...optional(message)]); }
  get<T = string>(key: Key) { return this.command<T | null>(["GET", key]); }
  getBuffer(key: Key) { return this.command<Uint8Array | null>(["GET", key], { binary: true }); }
  getdel<T = string>(key: Key) { return this.command<T | null>(["GETDEL", key]); }
  getex<T = string>(key: Key, opts: Deadline & { persist?: boolean } = {}) {
    return this.command<T | null>(["GETEX", key, ...options(opts)]);
  }
  getset<T = string>(key: Key, value: unknown) { return this.command<T | null>(["GETSET", key, value]); }
  set<T>(key: Key, value: T, opts: SetOptions = {}) {
    return this.command<"OK" | T | null>(["SET", key, value, ...options(opts)]);
  }
  setex(key: Key, seconds: number, value: unknown) {
    return this.command<"OK">(["SETEX", key, seconds, value]);
  }
  psetex(key: Key, ms: number, value: unknown) { return this.command<"OK">(["PSETEX", key, ms, value]); }
  setnx(key: Key, value: unknown) { return this.command<0 | 1>(["SETNX", key, value]); }
  mget<T extends unknown[] = (string | null)[]>(...keys: Key[] | [Key[]]) {
    return this.command<T>(["MGET", ...keys.flat()]);
  }
  mset(fields: Fields) { return this.command<"OK">(["MSET", ...pairs(fields)]); }
  msetnx(fields: Fields) { return this.command<0 | 1>(["MSETNX", ...pairs(fields)]); }
  incr(key: Key) { return this.command<Integer>(["INCR", key]); }
  decr(key: Key) { return this.command<Integer>(["DECR", key]); }
  incrby(key: Key, by: number | bigint) { return this.command<Integer>(["INCRBY", key, by]); }
  decrby(key: Key, by: number | bigint) { return this.command<Integer>(["DECRBY", key, by]); }
  incrbyfloat(key: Key, by: number) { return this.command<number | string>(["INCRBYFLOAT", key, by]); }
  append(key: Key, value: string | Uint8Array) { return this.command<number>(["APPEND", key, value]); }
  strlen(key: Key) { return this.command<number>(["STRLEN", key]); }
  del(...keys: Key[]) { return this.command<number>(["DEL", ...keys]); }
  unlink(...keys: Key[]) { return this.command<number>(["UNLINK", ...keys]); }
  exists(...keys: Key[]) { return this.command<number>(["EXISTS", ...keys]); }
  ttl(key: Key) { return this.command<number>(["TTL", key]); }
  pttl(key: Key) { return this.command<number>(["PTTL", key]); }
  expire(key: Key, seconds: number, flag?: Condition) {
    return this.command<0 | 1>(["EXPIRE", key, seconds, ...optional(flag)]);
  }
  pexpire(key: Key, ms: number, flag?: Condition) {
    return this.command<0 | 1>(["PEXPIRE", key, ms, ...optional(flag)]);
  }
  expireat(key: Key, at: number, flag?: Condition) {
    return this.command<0 | 1>(["EXPIREAT", key, at, ...optional(flag)]);
  }
  pexpireat(key: Key, at: number, flag?: Condition) {
    return this.command<0 | 1>(["PEXPIREAT", key, at, ...optional(flag)]);
  }
  persist(key: Key) { return this.command<0 | 1>(["PERSIST", key]); }
  type(key: Key) { return this.command<string>(["TYPE", key]); }
  rename(key: Key, dest: Key) { return this.command<"OK">(["RENAME", key, dest]); }
  keys(pattern: string) { return this.command<string[]>(["KEYS", pattern]); }
  scan(cursor: string | number, opts: { match?: string; count?: number; type?: string } = {}) {
    return this.command<[string, string[]]>(["SCAN", cursor, ...options(opts)]);
  }
  dbsize() { return this.command<number>(["DBSIZE"]); }
  flushdb() { return this.command<"OK">(["FLUSHDB"]); }
  hset(key: Key, fields: Fields) { return this.command<number>(["HSET", key, ...pairs(fields)]); }
  hsetnx(key: Key, field: string, value: unknown) {
    return this.command<0 | 1>(["HSETNX", key, field, value]);
  }
  hget<T = string>(key: Key, field: string) { return this.command<T | null>(["HGET", key, field]); }
  hgetall<T = Fields>(key: Key) { return this.command<T | null>(["HGETALL", key]); }
  hmget<T = Fields>(key: Key, ...fields: string[]) {
    return this.command<T | null>(["HMGET", key, ...fields]);
  }
  hdel(key: Key, ...fields: string[]) { return this.command<number>(["HDEL", key, ...fields]); }
  hexists(key: Key, field: string) { return this.command<0 | 1>(["HEXISTS", key, field]); }
  hlen(key: Key) { return this.command<number>(["HLEN", key]); }
  hkeys(key: Key) { return this.command<string[]>(["HKEYS", key]); }
  hvals<T = string>(key: Key) { return this.command<T[]>(["HVALS", key]); }
  hincrby(key: Key, field: string, by: number | bigint) {
    return this.command<Integer>(["HINCRBY", key, field, by]);
  }
  sadd(key: Key, ...members: unknown[]) { return this.command<number>(["SADD", key, ...members]); }
  srem(key: Key, ...members: unknown[]) { return this.command<number>(["SREM", key, ...members]); }
  smembers<T extends unknown[] = string[]>(key: Key) { return this.command<T>(["SMEMBERS", key]); }
  sismember(key: Key, member: unknown) { return this.command<0 | 1>(["SISMEMBER", key, member]); }
  scard(key: Key) { return this.command<number>(["SCARD", key]); }
  lpush(key: Key, ...values: unknown[]) { return this.command<number>(["LPUSH", key, ...values]); }
  rpush(key: Key, ...values: unknown[]) { return this.command<number>(["RPUSH", key, ...values]); }
  lpop<T = string>(key: Key, count?: number) {
    return this.command<T | T[] | null>(["LPOP", key, ...optional(count)]);
  }
  rpop<T = string>(key: Key, count?: number) {
    return this.command<T | T[] | null>(["RPOP", key, ...optional(count)]);
  }
  llen(key: Key) { return this.command<number>(["LLEN", key]); }
  lrange<T = string>(key: Key, start: number, stop: number) {
    return this.command<T[]>(["LRANGE", key, start, stop]);
  }
  ltrim(key: Key, start: number, stop: number) {
    return this.command<"OK">(["LTRIM", key, start, stop]);
  }
  zadd(key: Key, first: Score | ZAddOptions, ...more: Score[]) {
    const flags = "score" in first ? [] : options(first);
    const members = "score" in first ? [first, ...more] : more;
    return this.command<number | null>(["ZADD", key, ...flags,
      ...members.flatMap((m) => [m.score, m.member])]);
  }
  zrange<T extends unknown[] = string[]>(key: Key, min: number | string, max: number | string, opts: ZRangeOptions = {}) {
    const { offset, count, ...flags } = opts;
    const limit = offset === undefined ? [] : ["LIMIT", offset, count];
    return this.command<T>(["ZRANGE", key, min, max, ...options(flags), ...limit]);
  }
  zcard(key: Key) { return this.command<number>(["ZCARD", key]); }
  zscore(key: Key, member: unknown) { return this.command<number | null>(["ZSCORE", key, member]); }
  zrem(key: Key, ...members: unknown[]) { return this.command<number>(["ZREM", key, ...members]); }
  zincrby(key: Key, by: number, member: unknown) {
    return this.command<number>(["ZINCRBY", key, by, member]);
  }
  publish(channel: Key, message: unknown) { return this.command<number>(["PUBLISH", channel, message]); }
  eval<A extends unknown[] = unknown[], T = unknown>(script: string, keys: Key[], args?: A) {
    return this.command<T>(["EVAL", script, keys.length, ...keys, ...(args ?? [])]);
  }
  evalsha<A extends unknown[] = unknown[], T = unknown>(sha: string, keys: Key[], args?: A) {
    return this.command<T>(["EVALSHA", sha, keys.length, ...keys, ...(args ?? [])]);
  }
  scriptLoad(script: string) { return this.command<string>(["SCRIPT", "LOAD", script]); }
  scriptExists(...hashes: string[]) { return this.command<number[]>(["SCRIPT", "EXISTS", ...hashes]); }
  scriptFlush() { return this.command<"OK">(["SCRIPT", "FLUSH"]); }
}

type PipelineResults = ({ result: unknown; error?: never } | { result?: never; error: string })[];

export class Pipeline extends Commands<true> {
  readonly #commands: Call[] = [];
  readonly #run: (commands: Call[]) => Promise<unknown[]>;

  constructor(run: (commands: Call[]) => Promise<unknown[]>) {
    super();
    this.#run = run;
  }

  protected submit<T>(call: Call): Pipeline {
    this.#commands.push(call);
    return this;
  }

  rateLimit(key: Key, options: RateLimitOptions) {
    return this.submit(rateLimitCall(key, options));
  }

  getOrSet<T>(key: Key, value: T extends (...args: never[]) => unknown ? never : T, options: GetOrSetOptions = {}) {
    return this.submit(getOrSetCall(key, value, options));
  }

  length() { return this.#commands.length; }

  exec(opts: { keepErrors: true }): Promise<PipelineResults>;
  exec<T extends unknown[] = unknown[]>(opts?: { keepErrors?: false }): Promise<T>;
  async exec(opts?: { keepErrors?: boolean }) {
    if (!this.length()) throw new RedisError("Pipeline is empty");
    const values = await this.#run(this.#commands.splice(0));
    return values.map((value, i) => {
      if (value instanceof RedisError) {
        if (opts?.keepErrors) return { error: value.message };
        throw new RedisError(`Command ${i + 1} failed: ${value.message}`);
      }
      return opts?.keepErrors ? { result: value } : value;
    });
  }
}

type Waiting = { call: Prepared; resolve: (value: unknown) => void; reject: (cause: unknown) => void };

export class Redis extends Commands<false> {
  readonly #transport: Transport;
  readonly #batchSize: number;
  #waiting: Waiting[] = [];
  #bytes = 0;
  #args = 0;

  constructor(config: RedisConfig | BindingConfig) {
    super();
    this.#transport = new Transport(config);
    this.#batchSize = config.enableAutoPipelining === false ? 1 : (config.maxBatchSize ?? 128);
    if (!Number.isInteger(this.#batchSize) || this.#batchSize < 1 || this.#batchSize > 1024) {
      throw new RangeError("maxBatchSize must be between 1 and 1024");
    }
  }

  static fromBinding(binding: RedisBinding, options: BindingOptions = {}) {
    return new Redis({ ...options, binding });
  }

  static fromEnv(config: Omit<RedisConfig, "url" | "token"> = {}) {
    const env = (globalThis as { process?: { env?: Record<string, string> } }).process?.env;
    if (env?.RADISH_URL || env?.RADISH_AUTH_TOKEN) {
      if (!env.RADISH_URL || !env.RADISH_AUTH_TOKEN) throw new TypeError("Set both RADISH_URL and RADISH_AUTH_TOKEN");
      return new Redis({ ...config, url: env.RADISH_URL, token: env.RADISH_AUTH_TOKEN });
    }
    if (env?.UPSTASH_REDIS_REST_URL && env.UPSTASH_REDIS_REST_TOKEN) {
      return new Redis({ transport: "rest", ...config, url: env.UPSTASH_REDIS_REST_URL, token: env.UPSTASH_REDIS_REST_TOKEN });
    }
    throw new TypeError("Set RADISH_URL and RADISH_AUTH_TOKEN");
  }

  get stats() { return { ...this.#transport.stats }; }

  async rateLimit(key: Key, options: RateLimitOptions): Promise<RateLimitResult> {
    return this.submit(rateLimitCall(key, options));
  }

  getOrSet<T>(key: Key, value: T | (() => T | Promise<T>), options: GetOrSetOptions & { binary: true }): Promise<Uint8Array>;
  getOrSet<T>(key: Key, value: T | (() => T | Promise<T>), options?: GetOrSetOptions): Promise<T>;
  async getOrSet(key: Key, value: unknown, options: GetOrSetOptions = {}): Promise<unknown> {
    if (typeof value !== "function") return this.submit(getOrSetCall(key, value, options));
    return loadCache(key, () => value(), options,
      (args, binary) => this.command(args, { binary }), this.#transport.signal);
  }

  protected submit<T>(call: Call): Promise<T> {
    return new Promise<unknown>((resolve, reject) => {
      const prepared = this.#transport.prepare(call);
      const size = prepared.bytes.length + 1;
      if (this.#bytes + size + 1 > this.#transport.maxBytes ||
          this.#args + call.args.length > this.#transport.maxArguments) this.#flush();
      this.#waiting.push({ call: prepared, resolve, reject });
      this.#bytes += size;
      this.#args += call.args.length;
      if (this.#waiting.length >= this.#batchSize) this.#flush();
      else if (this.#waiting.length === 1) queueMicrotask(() => this.#flush());
    }) as Promise<T>;
  }

  #flush(): void {
    if (!this.#waiting.length) return;
    const batch = this.#waiting;
    this.#waiting = [];
    this.#bytes = 0;
    this.#args = 0;
    this.#transport.send(batch.map((p) => p.call)).then(
      (values) => batch.forEach((p, i) => {
        const answer = values[i];
        if (answer instanceof RedisError) p.reject(answer);
        else p.resolve(answer);
      }),
      (cause: unknown) => batch.forEach((p) => p.reject(cause)),
    );
  }

  pipeline() { return new Pipeline((commands) => this.#batch(commands, false)); }
  multi() { return new Pipeline((commands) => this.#batch(commands, true)); }

  async #batch(commands: Call[], transaction: boolean) {
    this.#flush();
    const calls = commands.map((cmd) => this.#transport.prepare(cmd));
    if (transaction) return this.#transport.send(calls, true);
    const packets: Promise<unknown[]>[] = [];
    let batch: Prepared[] = [];
    let size = 1;
    let args = 0;
    for (const call of calls) {
      if (batch.length && (size + call.bytes.length + 1 > this.#transport.maxBytes ||
          args + call.args.length > this.#transport.maxArguments || batch.length >= 1024)) {
        packets.push(this.#transport.send(batch));
        batch = [];
        size = 1;
        args = 0;
      }
      batch.push(call);
      size += call.bytes.length + 1;
      args += call.args.length;
    }
    packets.push(this.#transport.send(batch));
    return (await Promise.all(packets)).flat();
  }

  [Symbol.dispose]() { this.close(); }

  close(): void {
    this.#transport.close();
    for (const p of this.#waiting) p.reject(new TransportError("Redis client disconnected", false));
    this.#waiting = [];
    this.#bytes = 0;
    this.#args = 0;
  }
}
