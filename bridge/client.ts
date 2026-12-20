import { Client } from "../sdk/client.js";
import { NetworkTransport, type RedisConfig } from "./transport.js";

export { Pipeline, type SetOptions, type WriteOptions } from "../sdk/client.js";
export { RedisError, TransportError } from "../sdk/protocol.js";
export type { GetOrSetOptions, RateLimitOptions, RateLimitResult } from "../sdk/native.js";
export type { RedisConfig };

type Key = string | Uint8Array;

export class Redis extends Client<Uint8Array<ArrayBuffer>> {
  constructor(config: RedisConfig) {
    super(new NetworkTransport(config), config);
  }

  static fromEnv(config: Omit<RedisConfig, "url" | "token"> = {}) {
    const env = (globalThis as { process?: { env?: Record<string, string> } }).process?.env;
    const url = env?.DOREDIS_URL ?? env?.RADISH_URL;
    const token = env?.DOREDIS_AUTH_TOKEN ?? env?.RADISH_AUTH_TOKEN;
    if (url || token) {
      if (!url || !token) throw new TypeError("Set both DOREDIS_URL and DOREDIS_AUTH_TOKEN");
      return new Redis({ ...config, url, token });
    }
    if (env?.UPSTASH_REDIS_REST_URL && env.UPSTASH_REDIS_REST_TOKEN) {
      return new Redis({ transport: "rest", ...config, url: env.UPSTASH_REDIS_REST_URL, token: env.UPSTASH_REDIS_REST_TOKEN });
    }
    throw new TypeError("Set DOREDIS_URL and DOREDIS_AUTH_TOKEN");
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
