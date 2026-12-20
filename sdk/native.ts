import { RedisError, TransportError, type Call } from "./protocol.js";

type Key = string | Uint8Array;
export type RateLimitOptions = {
  limit: number;
  windowMs: number;
  cost?: number;
  /** Wait for durable storage confirmation. Defaults to false for soft throttling. */
  strict?: boolean;
};
export type RateLimitResult = { success: boolean; limit: number; remaining: number; reset: number };
export type GetOrSetOptions = {
  ex?: number;
  px?: number;
  /** Wait for durable storage confirmation, including on hits from an earlier fast fill. */
  strict?: boolean;
  binary?: boolean;
  leaseMs?: number;
  waitTimeoutMs?: number;
};

function integer(name: string, value: number, min = 1, max = Number.MAX_SAFE_INTEGER) {
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new RangeError(`${name} must be an integer between ${min} and ${max}`);
  }
  return value;
}

function duration(name: string, value: number, scale = 1) {
  return integer(name, value, 1, Math.floor((8_640_000_000_000_000 - Date.now()) / scale));
}

export function rateLimitArgs(key: Key, { limit, windowMs, cost, strict = false }: RateLimitOptions) {
  if (typeof strict !== "boolean") throw new TypeError("strict must be a boolean");
  const args = ["RATELIMIT", key, integer("limit", limit), duration("windowMs", windowMs)];
  if (cost !== undefined) args.push(integer("cost", cost, 1, limit));
  if (strict) args.push("STRICT");
  return args;
}

export function rateLimitResult(value: unknown): RateLimitResult {
  if (!Array.isArray(value) || value.length !== 4 || !value.every(Number.isSafeInteger) ||
      (value[0] !== 0 && value[0] !== 1)) throw new RedisError("Invalid RATELIMIT reply");
  return { success: value[0] === 1, limit: value[1], remaining: value[2], reset: value[3] };
}

function cacheFlags({ ex, px, strict = false }: GetOrSetOptions) {
  if (typeof strict !== "boolean") throw new TypeError("strict must be a boolean");
  if (ex !== undefined && px !== undefined) throw new TypeError("Specify only one of ex and px");
  const expiry: (string | number)[] = [];
  if (ex !== undefined) expiry.push("EX", duration("ex", ex, 1000));
  if (px !== undefined) expiry.push("PX", duration("px", px));
  const confirmation = strict ? ["STRICT"] : [];
  return { confirmation, insert: [...expiry, ...confirmation] };
}

export function cacheTimeouts({ leaseMs = 10_000, waitTimeoutMs = leaseMs }: GetOrSetOptions = {}) {
  return {
    leaseMs: integer("leaseMs", leaseMs, 1, 60_000),
    waitTimeoutMs: integer("waitTimeoutMs", waitTimeoutMs, 0),
  };
}

function cacheValue(value: unknown) {
  if (!Array.isArray(value) || value.length !== 2 || (value[0] !== 0 && value[0] !== 1)) {
    throw new RedisError("Invalid cache reply");
  }
  return value[1] as unknown;
}

export function rateLimitCall(key: Key, options: RateLimitOptions): Call {
  return { args: rateLimitArgs(key, options), binary: false, map: rateLimitResult };
}

export function getOrSetCall(key: Key, value: unknown, options: GetOrSetOptions): Call {
  if (typeof value === "function") throw new TypeError("Cache loaders cannot run in pipelines or transactions");
  if (value instanceof Promise) throw new TypeError("Pass a cache loader instead of a promise");
  return { args: ["GETORSET", key, value, ...cacheFlags(options).insert], binary: options.binary === true, map: cacheValue };
}

function waitOrLoad(ms: number, signal: AbortSignal, loader?: () => unknown) {
  signal.throwIfAborted();
  let cancel: () => void;
  let timer: ReturnType<typeof setTimeout>;
  return new Promise<unknown>((resolve, reject) => {
    cancel = () => reject(signal.reason);
    timer = setTimeout(() => {
      if (loader) reject(new RedisError("Cache loader timed out"));
      else resolve(undefined);
    }, ms);
    signal.addEventListener("abort", cancel, { once: true });
    if (loader) Promise.resolve(loader()).then(resolve, reject);
  }).finally(() => {
    clearTimeout(timer);
    signal.removeEventListener("abort", cancel);
  });
}

export async function loadCache(
  key: Key,
  loader: () => unknown,
  options: GetOrSetOptions,
  command: (args: readonly unknown[], binary: boolean) => Promise<unknown>,
  signal: AbortSignal = new AbortController().signal,
  wait?: (ms: number) => Promise<void>,
): Promise<unknown> {
  const { confirmation, insert } = cacheFlags(options);
  const { leaseMs, waitTimeoutMs } = cacheTimeouts(options);
  const binary = options.binary === true;
  const prefix = ["CACHE.FILL", typeof key === "string" ? key : new Uint8Array(key)];
  const started = Date.now();
  let backoff = 8;
  for (;;) {
    signal.throwIfAborted();
    const reply = await command([...prefix, "CLAIM", leaseMs, ...confirmation], binary);
    signal.throwIfAborted();
    if (!Array.isArray(reply) || reply.length !== 2) throw new RedisError("Invalid cache claim reply");
    const [status, payload] = reply;
    if (status === 0) return payload;
    if (status === 2 && Number.isSafeInteger(payload) && payload > 0) {
      const remaining = waitTimeoutMs - (Date.now() - started);
      if (remaining <= 0) throw new RedisError("Cache wait timed out");
      const delay = Math.min(remaining, payload);
      if (wait) await wait(delay);
      else await waitOrLoad(Math.min(delay, Math.ceil(backoff * (0.5 + Math.random() / 2))), signal);
      if (Date.now() - started >= waitTimeoutMs) throw new RedisError("Cache wait timed out");
      backoff = Math.min(250, backoff * 2);
      continue;
    }
    const token = payload instanceof Uint8Array ? new TextDecoder().decode(payload) : payload;
    if (status !== 1 || typeof token !== "string" ||
        !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(token)) {
      throw new RedisError("Invalid cache claim token");
    }
    let committing = false;
    try {
      const began = Date.now();
      const value = await waitOrLoad(leaseMs, signal, loader);
      signal.throwIfAborted();
      if (Date.now() - began >= leaseMs) throw new RedisError("Cache loader timed out");
      committing = true;
      return cacheValue(await command([...prefix, "COMMIT", token, value, ...insert], binary));
    } catch (error) {
      if (!signal.aborted && !(committing && error instanceof TransportError && error.executionUnknown)) {
        await command([...prefix, "RELEASE", token], false).catch(() => {});
      }
      throw error;
    }
  }
}
