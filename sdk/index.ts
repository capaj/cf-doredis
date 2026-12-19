import { Client } from "./client";
import { RpcTransport, type RedisBinding } from "./rpc";
import type { BindingOptions } from "./transport";

export { Pipeline, type SetOptions } from "./client";
export { RedisError, TransportError } from "./protocol";
export type { RedisBinding, BindingOptions };
export type { GetOrSetOptions, RateLimitOptions, RateLimitResult } from "./native";

export class Redis extends Client<Uint8Array[]> {
  constructor(config: BindingOptions & { binding: RedisBinding }) {
    super(new RpcTransport(config.binding, config), config);
  }

  static fromBinding(binding: RedisBinding, options: BindingOptions = {}) {
    return new Redis({ ...options, binding });
  }
}
