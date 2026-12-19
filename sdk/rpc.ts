import { decodeFrame, RedisError, TransportError } from "./protocol";

type Session = {
  execute(payload: Uint8Array, transaction: boolean): PromiseLike<Uint8Array>;
};

export type RedisBinding = {
  openSession(): Session & PromiseLike<Session & Disposable>;
};

export class RpcChannel {
  #target: (Session & Disposable) | undefined;
  #opening: ReturnType<RedisBinding["openSession"]> | undefined;

  constructor(
    private readonly binding: RedisBinding,
    private readonly abort: AbortController,
    private readonly stats: { connections: number; messages: number; commands: number },
    private readonly timeout: number,
  ) {}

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

  async send(payload: Uint8Array, count: number, transaction: boolean) {
    const signal = this.abort.signal;
    signal.throwIfAborted();
    const session = this.#target ?? this.#opening ?? this.#open();
    let cancel!: () => void;
    const timer = setTimeout(() => this.close("Redis RPC timed out"), this.timeout);
    try {
      const bytes = await new Promise<Uint8Array>((resolve, reject) => {
        cancel = () => reject(signal.reason);
        signal.addEventListener("abort", cancel, { once: true });
        this.stats.messages++;
        this.stats.commands += count;
        session.execute(payload, transaction).then(resolve, reject);
      });
      const replies = decodeFrame(bytes);
      const result = replies[0];
      if (replies.length !== 1) throw new Error("Unexpected RPC frame count");
      if (result instanceof RedisError) {
        if (result.message.startsWith("ERR response exceeds")) throw new Error(result.message);
        throw result;
      }
      if (!Array.isArray(result) || result.length !== count) throw new Error("Unexpected RPC reply count");
      return result;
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
