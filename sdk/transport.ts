import { MAX_ARGUMENTS, MAX_QUEUED_COMMANDS, MAX_REQUEST_BYTES } from "./limits.js";
import { type Call, deserialize, TransportError } from "./protocol.js";

export type BindingOptions = {
  enableAutoPipelining?: boolean;
  automaticDeserialization?: boolean;
  maxBatchSize?: number;
  timeoutMs?: number;
};

export type Prepared<T> = Call & { payload: T; size: number };

export abstract class Transport<T> {
  readonly stats = { connections: 0, messages: 0, commands: 0 };
  readonly maxBytes = MAX_REQUEST_BYTES;
  readonly maxArguments: number = MAX_ARGUMENTS;
  protected readonly timeout: number;
  protected abort = new AbortController();
  readonly #automatic: boolean;
  #outstandingBytes = 0;
  #outstandingCount = 0;

  constructor(options: BindingOptions) {
    this.timeout = options.timeoutMs ?? 10000;
    this.#automatic = options.automaticDeserialization !== false;
    if (!Number.isSafeInteger(this.timeout) || this.timeout < 1) throw new RangeError("Invalid timeoutMs");
  }

  get signal() { return this.abort.signal; }

  abstract close(): void;
  protected abstract encode(call: Call): { payload: T; size: number };
  protected abstract exchange(calls: Prepared<T>[], transaction: boolean): Promise<unknown[]>;

  prepare(call: Call): Prepared<T> {
    if (call.args.length > MAX_ARGUMENTS) throw new RangeError("Too many Redis arguments");
    const prepared = this.encode(call);
    if (prepared.size > this.maxBytes) throw new RangeError("Redis request exceeds transport limit");
    return { ...call, ...prepared };
  }

  async send(calls: Prepared<T>[], transaction = false): Promise<unknown[]> {
    const count = calls.length;
    if (transaction && calls.reduce((n, call) => n + call.args.length, 0) > this.maxArguments) {
      throw new RangeError("Transaction exceeds transport argument limit");
    }
    const size = calls.reduce((n, call) => n + call.size, 0);
    if (count > MAX_QUEUED_COMMANDS || size > this.maxBytes) throw new RangeError("Batch exceeds transport limit");
    if (this.#outstandingBytes + size > 32 * 1024 * 1024 || this.#outstandingCount + count > 8192) {
      throw new TransportError("Too many outstanding commands", false);
    }
    this.#outstandingBytes += size;
    this.#outstandingCount += count;
    try {
      const results = await this.exchange(calls, transaction);
      return calls.map((call, i) => deserialize(call, results[i], this.#automatic));
    } finally {
      this.#outstandingBytes -= size;
      this.#outstandingCount -= count;
    }
  }
}
