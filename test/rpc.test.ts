import { expect, test } from "bun:test";
import { Redis, RedisError, TransportError, type BindingOptions, type RedisBinding } from "../sdk";
import { Expiry } from "../src/expiry";
import { executeBatch } from "../src/rpc";
import { Executor } from "../src/executor";
import { Store } from "../src/store";
import { encodeUtf8 } from "../src/types";
import { FakeSqlStorage } from "./sqlite-adapter";

function fixture() {
  const sql = new FakeSqlStorage();
  const store = new Store(sql);
  const executor = new Executor({
    sql, store, atomically: run => sql.db.transaction(run)(),
  });
  const control = {opens: 0, batches: 0, disposed: 0, alarms: 0, dropReply: false};
  const expiry = new Expiry(store, {
    async getAlarm() { return null },
    async setAlarm() { control.alarms++ },
    async deleteAlarm() {},
  });
  const run = (commands: Uint8Array[][], transaction = false) => executeBatch({executor, expiry}, commands, transaction);
  const binding: RedisBinding = {
    openSession() {
      control.opens++;
      const target = {
        async execute(payload: Uint8Array[][], transaction: boolean) {
          control.batches++;
          const result = await run(payload, transaction);
          if (control.dropReply) throw new Error("Lost RPC reply");
          return result;
        },
        [Symbol.dispose]() { control.disposed++; },
      };
      return Object.assign(Promise.resolve(target), {execute: target.execute});
    },
  };
  return {control, sql, run, client: (options?: BindingOptions) => Redis.fromBinding(binding, options)};
}

const command = (...args: string[]) => args.map(encodeUtf8);

test("preconnect opens one session without sending commands and reuses it for batches", async () => {
  const {client, control} = fixture();
  expect(() => client({preconnect: true, maxBatchSize: 0})).toThrow("maxBatchSize");
  expect(control.opens).toBe(0);
  {
    using db = client({preconnect: true});
    expect(control.opens).toBe(1);
    expect(db.stats).toEqual({connections: 1, messages: 0, commands: 0});
    await Bun.sleep(0);
    expect(control.batches).toBe(0);
    expect(await Promise.all([db.get("key"), db.incr("key")])).toEqual([null, 1]);
    expect(await db.get<number>("key")).toBe(1);
    expect(db.stats).toEqual({connections: 1, messages: 2, commands: 3});
    expect(control.opens).toBe(1);
  }
  expect(control.disposed).toBe(1);
});

test("unused preconnections release late targets without submitting a batch", async () => {
  const {client, control} = fixture();
  const db = client({preconnect: true});
  db.close();
  db.close();
  await Bun.sleep(0);
  expect(control.batches).toBe(0);
  expect(control.disposed).toBe(1);
});

test("a failed preconnection leaves subsequent writes unsent", async () => {
  let attempts = 0;
  const execute = async () => { throw new Error("Unreachable"); };
  using db = Redis.fromBinding({openSession() {
    attempts++;
    return Object.assign(Promise.reject(new Error("Unavailable")), {execute});
  }}, {preconnect: true});
  await Bun.sleep(0);
  await expect(db.incr("key")).rejects.toMatchObject({executionUnknown: false});
  expect(db.stats.messages).toBe(0);
  expect(attempts).toBe(1);
});

test("binding sessions open lazily and multiplex auto batches, pipelines and MULTI", async () => {
  const {client, control} = fixture();
  {
    using db = client({maxBatchSize: 2});
    expect(control.opens).toBe(0);
    expect(await Promise.all([db.set("x", 1), db.incr("x"), db.get<number>("x")])).toEqual(["OK", 2, 2]);
    const key = new Uint8Array([0, 0xff]);
    const bytes = new Uint8Array([255, 0, 127, 128, 0]);
    const big = 9223372036854775807n;
    expect(await db.pipeline().set(key, bytes).getBuffer(key).incrby("n", big).exec())
      .toEqual(["OK", bytes, big.toString()]);
    expect(await db.multi().set("n", 4).get("n").exec()).toEqual(["OK", 4]);
    expect(db.stats).toEqual({connections: 1, commands: 8, messages: 4});
    expect(control.batches).toBe(4);
  }
  expect(control.disposed).toBe(1);
  using raw = client({automaticDeserialization: false});
  expect(await raw.get("x")).toBe("2");
  expect(control.opens).toBe(2);
});

test("binary SET compares the full value, preserves the deadline and does not rewrite identical bytes", async () => {
  const {client, sql, control} = fixture();
  using db = client();
  const key = new Uint8Array([0, 0xff]);
  const value = new Uint8Array([0, 0xfe, 0xff, 0]);
  await db.set(key, value, {ex: 120});
  const before = sql.exec("SELECT total_changes() AS n").one().n;
  expect(await db.set(key, value.slice(), {keepTtl: true})).toBe("OK");
  expect(sql.exec("SELECT total_changes() AS n").one().n).toBe(before);
  value[2] = 0xfe;
  expect(await db.set(key, value, {keepTtl: true})).toBe("OK");
  expect(await db.getBuffer(key)).toEqual(value);
  expect(await db.pttl(key)).toBeGreaterThan(110_000);
  expect(control.alarms).toBe(1);
});

test("Redis errors do not poison a session and EXEC aborts before any invalid transaction runs", async () => {
  const {client, control} = fixture();
  using db = client();
  await expect(db.multi().set("k", "should not exist").command(["unknown"]).exec()).rejects.toThrow("EXECABORT");
  expect(await db.get("k")).toBeNull();
  const replies = await db.multi().set("k", "str").incr("k").get("k").exec({keepErrors: true});
  expect(replies[1]?.error).toContain("integer");
  expect(replies[2]).toEqual({result: "str"});
  const [failure, good] = await Promise.allSettled([db.incr("k"), db.get("k")]);
  expect(failure.status === "rejected" && failure.reason instanceof RedisError).toBe(true);
  expect(good).toEqual({status: "fulfilled", value: "str"});
  expect(control.opens).toBe(1);
});

test("native commands and overlapping loaders use one target and keep expiration scheduling", async () => {
  const {client, control} = fixture();
  using db = client();
  const quota = {limit: 1, windowMs: 60_000};
  const [first, second] = await Promise.all([db.rateLimit("ip", quota), db.rateLimit("ip", quota)]);
  expect(first.success).toBe(true);
  expect(second).toEqual({...first, success: false});
  let loads = 0;
  const results = await Promise.all(Array.from({length: 6}, () =>
    db.getOrSet("item", async () => {
      loads++;
      return {id: await db.incr("loader")};
    }, {ex: 120})));
  expect(loads).toBe(1);
  expect(results).toEqual(Array(6).fill({id: 1}));
  expect(await db.pttl("item")).toBeGreaterThan(60_000);
  expect(control.alarms).toBe(1);
  expect(control.opens).toBe(1);
});

test("oversized and malformed RPC batches never execute a valid prefix", async () => {
  const {client, run} = fixture();
  const write = command("INCR", "n");
  for (const payload of [
    [], [write, []], [write, [encodeUtf8("PING"), "not bytes"]],
    [write, command("SUBSCRIBE", "x")], [write, command("WATCH", "x")],
    [write, [new Uint8Array(8_000_001)]],
    [write, [new Uint8Array(4_200_000), new Uint8Array(4_200_000)]],
    Array(1025).fill(write), [write, command("MGET", ...Array(8190).fill("a"))],
  ]) {
    expect(await run(payload as Uint8Array[][])).toHaveProperty("error");
  }
  using db = client();
  expect(await db.get("n")).toBeNull();
  await expect(db.command(["SUBSCRIBE", "c"])).rejects.toThrow("single Redis command");
  await expect(db.set("x", new Uint8Array(8_000_001))).rejects.toThrow("transport limit");
});

test("a lost reply invalidates the target and never retries a mutation", async () => {
  const {client, control} = fixture();
  using db = client();
  control.dropReply = true;
  await expect(db.incr("n")).rejects.toMatchObject({executionUnknown: true});
  control.dropReply = false;
  await expect(db.incr("n")).rejects.toMatchObject({executionUnknown: false});
  expect(control.opens).toBe(1);
  expect(control.batches).toBe(1);
  expect(control.disposed).toBe(1);
  using next = client();
  expect(await next.get<number>("n")).toBe(1);
});

test("argument-heavy batches split within a session and oversized transactions stay unsent", async () => {
  const {client, control} = fixture();
  using db = client();
  const keys = Array<string>(4096).fill("a");
  expect(await Promise.all([db.exists(...keys), db.exists(...keys)])).toEqual([0, 0]);
  expect(control.batches).toBe(2);
  expect(await db.pipeline().exists(...keys).exists(...keys).exec()).toEqual([0, 0]);
  expect(control.batches).toBe(4);
  await expect(db.multi().incr("n").exists(...keys).exists(...keys).exec()).rejects.toThrow("argument limit");
  expect(control.batches).toBe(4);
  expect(await db.get("n")).toBeNull();
  expect(control.opens).toBe(1);
});

test("failure to create a target before dispatch has a known outcome", async () => {
  let attempts = 0;
  using db = Redis.fromBinding({openSession() { attempts++; throw new Error("Binding unavailable"); }});
  await expect(db.incr("n")).rejects.toMatchObject({executionUnknown: false});
  await expect(db.incr("n")).rejects.toMatchObject({executionUnknown: false});
  expect(attempts).toBe(1);
});

test("closing before the auto batch flushes sends nothing and a closed binding stays closed", async () => {
  const {client, control} = fixture();
  const db = client();
  const unsent = db.incr("n");
  db.close();
  db.close();
  await expect(unsent).rejects.toMatchObject({executionUnknown: false});
  await expect(db.get("n")).rejects.toMatchObject({executionUnknown: false});
  expect(control.opens).toBe(0);
});

test.each([false, true])("calls pipeline through a pending session with preconnect=%s and match out-of-order replies", async preconnect => {
  const first = Promise.withResolvers<unknown[]>();
  let calls = 0, disposed = 0;
  const execute = () => ++calls === 1 ? first.promise : Promise.resolve([2]);
  const target = {execute, [Symbol.dispose]() { disposed++ }};
  const delayed = Promise.withResolvers<typeof target>();
  const db = Redis.fromBinding({openSession: () => Object.assign(delayed.promise, {execute})},
    {enableAutoPipelining: false, preconnect});
  const pending = db.incr("n");
  expect(await db.incr("n")).toBe(2);
  first.resolve([1]);
  expect(await pending).toBe(1);
  db.close();
  delayed.resolve(target);
  await Bun.sleep(0);
  expect(disposed).toBe(1);
});

test("a timeout rejects all in-flight calls and disposes the session once", async () => {
  let disposed = 0;
  const execute = () => new Promise<unknown[]>(() => {});
  const target = {execute, [Symbol.dispose]() { disposed++ }};
  using db = Redis.fromBinding({openSession: () => Object.assign(Promise.resolve(target), {execute})},
    {enableAutoPipelining: false, timeoutMs: 10});
  const results = await Promise.allSettled([db.incr("a"), db.incr("b")]);
  for (const r of results) {
    expect(r.status === "rejected" && r.reason instanceof TransportError && r.reason.executionUnknown).toBe(true);
  }
  expect(disposed).toBe(1);
  await expect(db.ping()).rejects.toMatchObject({executionUnknown: false});
  expect(db.stats.connections).toBe(1);
});

test("binding snapshots binary inputs and never initializes bridge tables", async () => {
  const {client, sql} = fixture();
  using db = client();
  const data = Uint8Array.of(255, 0, 80);
  const write = db.set("k", data);
  data.fill(42);
  await write;
  expect(await db.getBuffer("k")).toEqual(Uint8Array.of(255, 0, 80));
  await expect(db.command(["CONFIG", "GET", "maxmemory"])).rejects.toThrow("unknown command");
  expect(sql.db.query("SELECT name FROM sqlite_master WHERE name GLOB 'conn_*' OR name GLOB 'tier_*'").all()).toEqual([]);
});

test("binding rolls back all transaction writes on an unexpected SQLite error", async () => {
  const {client, sql} = fixture();
  using db = client();
  sql.db.exec("CREATE TRIGGER reject_b BEFORE INSERT ON meta WHEN NEW.key = x'62' BEGIN SELECT RAISE(ABORT, 'fixture'); END");
  await expect(db.multi().set("a", "yes", {ex: 60}).set("b", "no").exec()).rejects.toThrow("internal error");
  expect(await db.mget("a", "b")).toEqual([null, null]);
  expect(await db.set("a", "recovered")).toBe("OK");
});
