import { argumentsFor, RedisError, TransportError, type Call } from "./protocol.js";
import { commandBytes } from "./limits.js";
import { Transport, type BindingOptions, type Prepared } from "./transport.js";

type Result = unknown[] | {error: string};

type Session = {
  execute(commands: Uint8Array[][], transaction: boolean): PromiseLike<Result>;
};

export type RedisBinding = {
  openSession(): Session & PromiseLike<Session & Disposable>;
};

export class RpcTransport extends Transport<Uint8Array[]> {
  #target: (Session & Disposable) | undefined;
  #opening: ReturnType<RedisBinding["openSession"]> | undefined;

  constructor(private readonly binding: RedisBinding, options: BindingOptions) {
    super(options);
  }

  protected encode(call: Call) {
    const payload = argumentsFor(call);
    return {payload, size: commandBytes(payload)};
  }

  preconnect() {
    this.abort.signal.throwIfAborted();
    if (!this.#target && !this.#opening) this.#open();
  }

  close(message = "Redis RPC session closed", cause?: unknown) {
    if (this.abort.signal.aborted) return;
    this.abort.abort(new TransportError(message, false, cause));
    this.#target?.[Symbol.dispose]();
    this.#target = undefined;
    this.#opening = undefined;
  }

  #open() {
    try {
      const opening = this.binding.openSession();
      this.#opening = opening;
      this.stats.connections++;
      Promise.resolve(opening).then(target => {
        this.#opening = undefined;
        if (this.abort.signal.aborted) target[Symbol.dispose]();
        else this.#target = target;
      }, cause => this.close("Redis RPC session failed to open", cause));
      return opening;
    } catch (cause) {
      this.close("Redis RPC session failed to open", cause);
      throw this.abort.signal.reason;
    }
  }

  protected async exchange(calls: Prepared<Uint8Array[]>[], transaction: boolean) {
    const signal = this.abort.signal;
    signal.throwIfAborted();
    const session = this.#target ?? this.#opening ?? this.#open();
    let cancel!: () => void;
    const timer = setTimeout(() => this.close("Redis RPC timed out"), this.timeout);
    try {
      const result = await new Promise<Result>((resolve, reject) => {
        cancel = () => reject(signal.reason);
        signal.addEventListener("abort", cancel, { once: true });
        this.stats.messages++;
        this.stats.commands += calls.length;
        session.execute(calls.map(call => call.payload), transaction).then(resolve, reject);
      });
      if (!Array.isArray(result)) {
        if (result.error.startsWith("ERR response exceeds")) throw new Error(result.error);
        throw new RedisError(result.error);
      }
      if (result.length !== calls.length) throw new Error("Unexpected RPC reply count");
      return result.map(value =>
        value && typeof value === "object" && "error" in value ? new RedisError(String(value.error)) : value,
      );
    } catch (cause) {
      if (cause instanceof RedisError) throw cause;
      this.close("Redis RPC failed", cause);
      throw new TransportError(signal.reason.message, true, cause);
    } finally {
      clearTimeout(timer);
      signal.removeEventListener("abort", cancel);
    }
  }
}
