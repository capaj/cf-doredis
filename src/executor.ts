import { commandBytes, MAX_BULK_BYTES, MAX_QUEUED_BYTES, MAX_QUEUED_COMMANDS, MAX_RESPONSE_BYTES } from "../sdk/limits.js";
import { CacheFills } from "./cache.js";
import { dispatch, internalErrorFor, keysOf, registry, satisfiesArity } from "./commands/index.js";
import { strictFlag, type ConnState, type Ctx } from "./commands/spec.js";
import { fastCacheCommand } from "./commands/string.js";
import { STRING_TOO_LONG } from "./errors.js";
import { sizeOf } from "./reply.js";
import type { SqlStorage } from "./schema.js";
import type { Store } from "./store.js";
import { array, decodeUtf8, error, type Command, type Reply } from "./types.js";

export interface ExecutorHost {
  readonly sql: SqlStorage;
  readonly store: Store;
  atomically<T>(run: () => T): T;
}

export const FLUSH_COMMANDS = new Set(["flushall", "flushdb"]);
export const EXECABORT = error("EXECABORT Transaction discarded because of previous errors.");
const CONNECTION_ONLY = new Set([
  "auth", "hello", "client", "select", "quit", "reset", "watch", "unwatch", "multi", "exec", "discard",
  "publish", "subscribe", "unsubscribe", "psubscribe", "punsubscribe",
]);

const EXPIRY_COMMANDS = new Map([
  ["expire", 3], ["pexpire", 3], ["expireat", 3], ["pexpireat", 3], ["persist", 2], ["getex", 2],
]);

export class Executor {
  readonly fills = new CacheFills();
  protected onMutation?: (name: string, argv: Command) => void;
  protected hasWatchers() { return false; }

  constructor(private readonly host: ExecutorHost, private readonly commands = registry) {}

  request(commands: readonly Command[], now: number, transactional: boolean): Reply {
    let queueBytes = 0;
    const names: string[] = [];
    for (const argv of commands) {
      if (!argv[0]) return error("ERR empty command");
      if (argv.some(arg => arg.length > MAX_BULK_BYTES)) return STRING_TOO_LONG;
      const name = decodeUtf8(argv[0]).toLowerCase();
      if (CONNECTION_ONLY.has(name)) return error("ERR connection commands require the optional bridge");
      if (transactional) {
        const spec = this.commands.get(name);
        queueBytes += commandBytes(argv);
        if (!spec || name === "cache.fill" || !satisfiesArity(spec, argv) ||
            commands.length > MAX_QUEUED_COMMANDS || queueBytes > MAX_QUEUED_BYTES) return EXECABORT;
      }
      names.push(name);
    }
    const conn: ConnState = {protocol: 2, id: 0, name: null, db: 0, closeAfterReply: false};
    const run = () => {
      let remaining = MAX_RESPONSE_BYTES;
      const replies: Reply[] = [];
      for (let i = 0; i < commands.length; i++) {
        const reply = this.execute(conn, names[i]!, commands[i]!, now, transactional);
        remaining -= sizeOf(reply, 2);
        if (remaining < 0) {
          if (transactional) throw new RangeError("EXEC response exceeds 8 MiB");
          return error("ERR response exceeds 8 MiB. Commands may have executed");
        }
        replies.push(reply);
      }
      return array(replies);
    };
    return this.host.store.at(now, () => {
      if (!transactional) return run();
      try {
        return this.transaction(names, run);
      } catch (cause) {
        this.host.store.rollback();
        return internalErrorFor(cause);
      }
    });
  }

  protected execute(conn: ConnState, name: string, argv: Command, now: number, insideTransaction: boolean): Reply {
    const {store, sql} = this.host;
    const run = (prepared?: Pick<Ctx, "fastLimit" | "fastString">) => {
      const reply = dispatch({
        store, sql, now, conn, ...prepared, fills: this.fills, commands: this.commands,
        onWrite: (name, args, reply) => this.#onWrite(name, args, reply),
      }, argv);
      if (this.commands.get(name)?.write) this.#onWrite(name, argv, reply);
      return reply;
    };
    const reads = this.#reads(name);
    if (insideTransaction) return reads ? store.reading(run) : run();
    try {
      if (reads) return store.reading(run);
      // transactionSync closes the output gate. KV writes submitted together before yielding are atomic.
      if (name === "ratelimit" && argv.length >= 4 && argv.length <= 5 && !strictFlag(argv, 4) &&
          !this.fills.has(argv[1]!) && !this.hasWatchers()) {
        const fastLimit = store.prepareLimit(argv[1]!);
        if (fastLimit) return fastLimit.mode === "replaceSql" ? this.atomically(() => run({fastLimit})) : run({fastLimit});
      }
      const set = name === "set" && argv.length >= 3;
      const setex = (name === "setex" || name === "psetex") && (argv.length === 4 || argv.length === 5);
      const incr = name === "incr" && (argv.length === 2 || argv.length === 3);
      if ((set || setex || incr || fastCacheCommand(name, argv)) && !this.hasWatchers()) {
        const strict = strictFlag(argv, set ? 3 : setex ? 4 : incr ? 2 : Infinity);
        const fastString = store.prepareString(argv[1]!, strict);
        if (fastString) {
          const write = () => run({fastString});
          return fastString.mode === "fast" ? this.#withFills(write) : this.atomically(write);
        }
      }
      const required = EXPIRY_COMMANDS.get(name);
      if (required && argv.length >= required && !strictFlag(argv, required) && !this.hasWatchers() &&
          store.expiresWithoutSql(argv[1]!)) {
        return this.#withFills(() => store.unconfirmed(run));
      }
      return this.atomically(run);
    } catch (cause) {
      store.rollback();
      return internalErrorFor(cause);
    }
  }

  #reads(name: string) { return !this.host.store.tiered && !this.commands.get(name)?.write; }

  protected transaction<T>(names: readonly string[], run: () => T): T {
    return names.every(name => this.#reads(name)) ? run() : this.atomically(run);
  }

  protected atomically<T>(run: () => T): T {
    if (!this.fills.size) return this.host.atomically(run);
    return this.#withFills(() => this.host.atomically(run));
  }

  #withFills<T>(run: () => T): T {
    if (!this.fills.size) return run();
    let committed = false;
    try {
      const result = run();
      committed = true;
      return result;
    } finally {
      this.fills.finish(committed);
    }
  }

  #onWrite(name: string, argv: Command, reply: Reply) {
    if (reply.kind === "error" || (!this.fills.size && !this.onMutation)) return;
    const changed = this.#mutated(name, argv, reply);
    if (this.fills.size && (changed || name === "del" || name === "unlink")) {
      this.fills.invalidate(FLUSH_COMMANDS.has(name) ? null : keysOf(argv, this.commands));
    }
    if (changed) this.onMutation?.(name, argv);
  }

  #mutated(name: string, argv: Command, reply: Reply): boolean {
    if (name === "ratelimit" || name === "getorset" || name === "cache.fill") {
      if (name === "cache.fill" && decodeUtf8(argv[2]!).toLowerCase() !== "commit") return false;
      const flag = reply.kind === "array" && reply.value[0];
      return !!flag && flag.kind === "integer" && flag.value === 1n;
    }
    if (name === "set") {
      const flags = argv.slice(3).map((arg) => decodeUtf8(arg).toUpperCase());
      if (flags.includes("GET")) return flags.includes("NX") ? reply.kind === "null" :
        !flags.includes("XX") || reply.kind !== "null";
      return reply.kind !== "null";
    }
    if (name === "getex" && argv.length === (strictFlag(argv, 2) ? 3 : 2)) return false;
    if (reply.kind === "null") return false;
    if (reply.kind !== "integer" || reply.value !== 0n) return true;
    return !["del","unlink","persist","expire","expireat","pexpire","pexpireat",
      "setnx","msetnx","renamenx","copy","sadd","srem","smove","hsetnx","hdel","zrem"].includes(name);
  }
}
