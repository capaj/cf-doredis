import { expect, test } from "bun:test";
import { Redis, RedisError, TransportError, type BindingOptions, type RedisBinding } from "../sdk";
import { decodeFrame, encodeCall, packet } from "../sdk/protocol";
import { Expiry } from "../src/expiry";
import { executeBatch } from "../src/rpc";
import { SessionExecutor } from "../src/session";
import { Store } from "../src/store";
import { encodeUtf8 } from "../src/types";
import { FakeSqlStorage } from "./sqlite-adapter";

function fixture() {
  const sql = new FakeSqlStorage();
  const store = new Store(sql);
  const executor = new SessionExecutor({
    sql, store, peers: () => [], bucket: null, atomically: run => sql.db.transaction(run)(),
  });
  const control = {opens: 0, batches: 0, disposed: 0, alarms: 0, dropReply: false};
  const expiry = new Expiry(store, {
    async getAlarm() { return null },
    async setAlarm() { control.alarms++ },
  });
  const run = (bytes: Uint8Array, transaction = false) => executeBatch({executor, expiry}, bytes, transaction);
  const binding: RedisBinding = {
    openSession() {
      control.opens++;
      const target = {
        async execute(payload: Uint8Array, transaction: boolean) {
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
  return {control, run, client: (options?: BindingOptions) => Redis.fromBinding(binding, options)};
}

const command = (...args: string[]) => encodeCall({args, binary: false}, false);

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

test("oversized and truncated RPC batches never execute a valid prefix", async () => {
  const {client, run} = fixture();
  const write = command("INCR", "n");
  for (const payload of [
    new Uint8Array(), new Uint8Array(2 * 1024 * 1024 + 1),
    packet([write, encodeUtf8("*1\r\n$4\r\nPI").slice()], false, false),
    packet([write, encodeUtf8("*1\r\n:2\r\n").slice()], false, false),
    packet(Array(1025).fill(write), false, false),
    packet([write, command("MGET", ...Array(8190).fill("a"))], false, false),
  ]) {
    const [error] = decodeFrame(await run(payload));
    expect(error).toBeInstanceOf(RedisError);
  }
  using db = client();
  expect(await db.get("n")).toBeNull();
  await expect(db.command(["SUBSCRIBE", "c"])).rejects.toThrow("single Redis command");
  await expect(db.set("x", new Uint8Array(2 * 1024 * 1024))).rejects.toThrow("transport limit");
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

test("calls pipeline through the opening promise and match replies even if they arrive out of order", async () => {
  const first = Promise.withResolvers<Uint8Array>();
  let calls = 0, disposed = 0;
  const execute = () => ++calls === 1 ? first.promise : Promise.resolve(encodeUtf8("*1\r\n:2\r\n"));
  const target = {execute, [Symbol.dispose]() { disposed++ }};
  const delayed = Promise.withResolvers<typeof target>();
  const db = Redis.fromBinding({openSession: () => Object.assign(delayed.promise, {execute})},
    {enableAutoPipelining: false});
  const pending = db.incr("n");
  expect(await db.incr("n")).toBe(2);
  first.resolve(encodeUtf8("*1\r\n:1\r\n"));
  expect(await pending).toBe(1);
  db.close();
  delayed.resolve(target);
  await Bun.sleep(0);
  expect(disposed).toBe(1);
});

test("a timeout rejects all in-flight calls and disposes the session once", async () => {
  let disposed = 0;
  const execute = () => new Promise<Uint8Array>(() => {});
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
