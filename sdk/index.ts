import { Client } from "./client.js";
import { RpcTransport, type RedisBinding } from "./rpc.js";
import type { BindingOptions as ClientOptions } from "./transport.js";

export { Pipeline, type ExpireOptions, type SetOptions, type WriteOptions } from "./client.js";
export { RedisError, TransportError } from "./protocol.js";
export type { RedisBinding };
export type BindingOptions = ClientOptions & {
  /** Open the RPC session at construction, even if no commands are sent. */
  preconnect?: boolean;
};
export type { GetOrSetOptions, RateLimitOptions, RateLimitResult } from "./native.js";

export class Redis extends Client<Uint8Array[]> {
  constructor(config: BindingOptions & { binding: RedisBinding }) {
    const transport = new RpcTransport(config.binding, config);
    super(transport, config);
    if (config.preconnect === true) transport.preconnect();
  }

  static fromBinding(binding: RedisBinding, options: BindingOptions = {}) {
    return new Redis({ ...options, binding });
  }
}
