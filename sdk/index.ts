import { Client } from "./client.js";
import { RpcTransport, type RedisBinding } from "./rpc.js";
import type { BindingOptions } from "./transport.js";

export { Pipeline, type SetOptions, type WriteOptions } from "./client.js";
export { RedisError, TransportError } from "./protocol.js";
export type { RedisBinding, BindingOptions };
export type { GetOrSetOptions, RateLimitOptions, RateLimitResult } from "./native.js";

export class Redis extends Client<Uint8Array[]> {
  constructor(config: BindingOptions & { binding: RedisBinding }) {
    super(new RpcTransport(config.binding, config), config);
  }

  static fromBinding(binding: RedisBinding, options: BindingOptions = {}) {
    return new Redis({ ...options, binding });
  }
}
