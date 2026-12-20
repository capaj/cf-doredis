import { expect, test } from "bun:test";
import { getOrSetCall, loadCache, rateLimitArgs } from "../sdk/native";
import { Executor } from "../src/executor";
import { Expiry, GC_BATCH } from "../src/expiry";
import { FastStrings } from "../src/fast-strings";
import { Meter } from "../src/meter";
import { Store } from "../src/store";
import { array, bulk, decodeUtf8, encodeUtf8, integer, type Reply } from "../src/types";
import { FakeSqlStorage } from "./sqlite-adapter";

class Storage {
  values = new Map<string, unknown>();
  alarm: number | null = null;
  alarmModes: boolean[] = [];
  syncs = 0;
  transactions = 0;
  reject = false;
  readonly sql = new FakeSqlStorage();

  readonly kv: SyncKvStorage = {
    get: <T>(key: string) => this.values.get(key) as T | undefined,
    put: (key, value) => { this.values.set(key, value) },
    delete: key => this.values.delete(key),
    list: <T>({ prefix = "", startAfter = "", limit }: SyncKvListOptions = {}) =>
      [...this.values.keys()].filter(k => k.startsWith(prefix) && k > startAfter).sort()
        .slice(0, limit).map(k => [k, this.values.get(k)] as [string, T]),
  };

  async put(values: Record<string, unknown>, options: {allowUnconfirmed: true}) {
    expect(options.allowUnconfirmed).toBe(true);
    if (this.reject) throw new Error("storage backpressure");
    for (const [k, v] of Object.entries(values)) this.values.set(k, v);
  }

  async sync() { this.syncs++; }
  async getAlarm() { return this.alarm; }
  async setAlarm(time: number, options?: {allowUnconfirmed: boolean}) {
    this.alarm = time;
    this.alarmModes.push(!!options?.allowUnconfirmed);
  }

  atomic<T>(fn: () => T): T {
    this.transactions++;
    const snapshot = new Map(this.values);
    try { return this.sql.db.transaction(fn)(); }
    catch (cause) { this.values = snapshot; throw cause; }
  }
}

async function start(storage = new Storage()) {
  const meter = new Meter();
  const { sql } = storage;
  const store = new Store(sql, Date.now, "integer", new FastStrings(storage, meter));
  const expiry = new Expiry(store, storage);
  const executor = new Executor({sql, store, atomically: fn => storage.atomic(fn)});
  await expiry.load();
  async function run(at: number, ...args: string[]): Promise<Reply> {
    const reply = executor.request([args.map(encodeUtf8)], at, false);
    await expiry.flush();
    if (reply.kind !== "array") throw new Error("Missing reply");
    return reply.value[0]!;
  }
  async function fire(at: number) {
    storage.alarm = null;
    const count = store.sweep(at, GC_BATCH);
    await expiry.fired();
    return count;
  }
  return {storage, meter, store, executor, expiry, run, fire};
}

const result = (...values: number[]) => array(values.map(integer));

test("strict is explicit on the wire and old calls keep the short command form", () => {
  const q = { limit: 3, windowMs: 200 };
  const args = ["RATELIMIT", "ip", 3, 200];
  expect(rateLimitArgs("ip", q)).toEqual(args);
  expect(rateLimitArgs("ip", {...q, strict: false})).toEqual(args);
  expect(rateLimitArgs("ip", {...q, strict: true})).toEqual([...args, "STRICT"]);
  expect(rateLimitArgs("ip", {...q, cost: 2, strict: true})).toEqual([...args, 2, "STRICT"]);
});

test("only fast checks bypass transactionSync and strict decisions preserve the same counter", async () => {
  const {storage, meter, run} = await start();
  expect(await run(4, "RATELIMIT", "ip", "5", "100", "3")).toEqual(result(1, 5, 2, 104));
  expect(await run(5, "RATELIMIT", "ip", "5", "100")).toEqual(result(1, 5, 1, 104));
  expect(await run(6, "RATELIMIT", "ip", "5", "100", "2")).toEqual(result(0, 5, 1, 104));
  expect(storage.transactions).toBe(0);
  expect(meter.kvWrites).toBe(3);
  expect(storage.alarmModes).toEqual([true]);
  expect(await run(7, "RATELIMIT", "ip", "5", "200", "strict")).toEqual(result(1, 5, 0, 104));
  expect(await run(8, "RATELIMIT", "ip", "5", "200", "1", "STRICT")).toEqual(result(0, 5, 0, 104));
  expect(storage.transactions).toBe(2);
  expect(storage.syncs).toBe(1);
  expect(meter.kvWrites).toBe(4);
  expect(await run(9, "GET", "ip")).toEqual(bulk("5"));
  expect(await run(10, "PTTL", "ip")).toEqual(integer(94));
  expect(await run(11, "RATELIMIT", "new", "2", "200", "STRICT")).toEqual(result(1, 2, 1, 211));
  expect(await run(12, "RATELIMIT", "new", "2", "300")).toEqual(result(1, 2, 0, 211));
  expect(storage.values.size).toBe(2);
});

test("recovery re-arms lost alarms and a stale deadline cannot delete a new window", async () => {
  const {storage, run} = await start();
  await run(1, "RATELIMIT", "ip", "4", "100");
  storage.alarm = null;
  const reboot = await start(storage);
  expect(await reboot.run(10, "GET", "ip")).toEqual(bulk("1"));
  expect(await storage.getAlarm()).toBe(1000);
  expect(storage.alarmModes).toEqual([true, false]);
  expect(await reboot.run(101, "GET", "ip")).toEqual({kind: "null"});
  expect(await reboot.run(101, "RATELIMIT", "ip", "3", "1000")).toEqual(result(1, 3, 2, 1101));
  expect(await reboot.fire(1000)).toBe(1);
  expect(await storage.getAlarm()).toBe(2000);
  expect(await reboot.run(1001, "GET", "ip")).toEqual(bulk("1"));
  expect(await reboot.fire(2000)).toBe(1);
  expect(storage.alarm).toBeNull();
  expect(storage.values.size).toBe(0);
});

test("a busy SQL key switches to fast mode on renewal before the alarm has swept it", async () => {
  const {storage, meter, run} = await start();
  await run(1, "SET", "ip", "3", "PX", "20");
  expect(await run(10, "RATELIMIT", "ip", "4", "100")).toEqual(result(1, 4, 0, 21));
  expect(await run(21, "RATELIMIT", "ip", "4", "100")).toEqual(result(1, 4, 3, 121));
  expect(meter.kvWrites).toBe(2);
  const before = storage.transactions;
  expect(await run(22, "RATELIMIT", "ip", "4", "100")).toEqual(result(1, 4, 2, 121));
  expect(storage.transactions).toBe(before);
  expect(await run(23, "GET", "ip")).toEqual(bulk("2"));
  expect(await run(24, "DBSIZE")).toEqual(integer(1));
});

test("an unrelated cache fill keeps fast admission available while a competing fill is invalidated", async () => {
  const {storage, executor, run} = await start();
  executor.fills.claim(encodeUtf8("page"), 1, 100);
  expect(await run(2, "RATELIMIT", "ip", "3", "100")).toEqual(result(1, 3, 2, 102));
  expect(storage.transactions).toBe(0);
  expect(executor.fills.size).toBe(1);
  expect(await run(3, "RATELIMIT", "page", "3", "100")).toEqual(result(1, 3, 2, 103));
  expect(storage.transactions).toBe(1);
  expect(executor.fills.size).toBe(0);
});

test("SQL and fast windows share bounded cleanup and preserve unrelated DO keys", async () => {
  const {run, fire, storage} = await start();
  storage.values.set("custom", 1);
  await run(1, "SET", "normal", "n", "PX", "20");
  for (let i = 0; i < GC_BATCH; i++) await run(2, "RATELIMIT", String(i), "3", "40");
  expect(storage.alarmModes).toEqual([false]);
  expect(await fire(1000)).toBe(GC_BATCH);
  expect(storage.values.size).toBe(3);
  expect(await fire(1001)).toBe(1);
  expect(storage.alarm).toBeNull();
  await run(1100, "RATELIMIT", "ip", "1", "60");
  await run(1100, "FLUSHDB");
  expect([...storage.values]).toEqual([["custom", 1]]);
});

test("ordinary string commands can copy, move, persist, delete or replace fast counters", async () => {
  const {run, storage} = await start();
  await run(1, "RATELIMIT", "ip", "5", "100");
  expect(await run(2, "RANDOMKEY")).toEqual(bulk("ip"));
  expect(await run(2, "COPY", "ip", "copy")).toEqual(integer(1));
  expect(await run(2, "PTTL", "copy")).toEqual(integer(99));
  expect(await run(2, "RENAME", "ip", "copy")).toEqual({kind: "simple", value: "OK"});
  expect(await run(3, "GET", "copy")).toEqual(bulk("1"));
  expect(await run(3, "GET", "ip")).toEqual({kind: "null"});
  expect(storage.values.size).toBe(0);
  await run(4, "RATELIMIT", "ip", "5", "100");
  expect(await run(5, "PERSIST", "ip")).toEqual(integer(1));
  expect(await run(6, "PTTL", "ip")).toEqual(integer(-1));
  expect((await run(7, "RATELIMIT", "ip", "5", "100")).kind).toBe("error");
  expect(await run(8, "DEL", "ip")).toEqual(integer(1));
  await run(9, "RATELIMIT", "ip", "5", "100");
  expect((await run(9, "HSET", "ip", "f", "v")).kind).toBe("error");
  await run(10, "SET", "ip", "other", "KEEPTTL");
  expect(await run(10, "PTTL", "ip")).toEqual(integer(99));
  expect(storage.values.size).toBe(0);
  expect(await run(11, "GET", "ip")).toEqual(bulk("other"));
});

test("failed puts reach the caller and large keys use confirmed SQLite", async () => {
  const {run, storage} = await start();
  await run(1, "RATELIMIT", "k".repeat(2048), "3", "1000");
  expect(storage.alarmModes).toEqual([false]);
  expect(storage.values.size).toBe(0);
  storage.reject = true;
  await expect(run(2, "RATELIMIT", "k", "3", "1000")).rejects.toThrow("storage backpressure");
});

test("ready values and loader claims and commits send strict only when requested", async () => {
  expect(getOrSetCall("k", "STRICT", {}).args).toEqual(["GETORSET", "k", "STRICT"]);
  expect(getOrSetCall("k", "", {ex: 3, strict: true}).args).toEqual(["GETORSET", "k", "", "EX", 3, "STRICT"]);
  const token = crypto.randomUUID();
  for (const strict of [false, true]) {
    const commands: (readonly unknown[])[] = [];
    const result = await loadCache("page", () => "v", {strict, leaseMs: 2000, px: 50}, async args => {
      commands.push(args);
      return args[2] === "CLAIM" ? [1, token] : [1, "v"];
    });
    const suffix = strict ? ["STRICT"] : [];
    expect(result).toBe("v");
    expect(commands).toEqual([
      ["CACHE.FILL", "page", "CLAIM", 2000, ...suffix],
      ["CACHE.FILL", "page", "COMMIT", token, "v", "PX", 50, ...suffix],
    ]);
  }
});

test("strict hits wait for pending writes without replacing content or changing TTL", async () => {
  const {storage, meter, run} = await start();
  expect(await run(1, "GETORSET", "page", "STRICT", "PX", "100")).toEqual(array([integer(1), bulk("STRICT")]));
  const hit = array([integer(0), bulk("STRICT")]);
  expect(await run(2, "GETORSET", "page", "other")).toEqual(hit);
  expect(storage.transactions).toBe(0);
  expect(storage.alarmModes).toEqual([true]);
  expect(storage.syncs).toBe(0);
  expect(await run(3, "GETORSET", "page", "other", "EX", "9", "strict")).toEqual(hit);
  expect(await run(4, "CACHE.FILL", "page", "CLAIM", "30", "STRICT")).toEqual(hit);
  expect(storage.syncs).toBe(2);
  expect(await run(5, "PTTL", "page")).toEqual(integer(96));
  expect(meter.kvWrites).toBe(2);
  expect(await run(101, "GETORSET", "page", "new", "STRICT")).toEqual(array([integer(1), bulk("new")]));
  expect(storage.values.size).toBe(0);
  expect(await run(102, "GETORSET", "page", "older")).toEqual(array([integer(0), bulk("new")]));
  expect(await run(102, "PTTL", "page")).toEqual(integer(-1));
});

test("default loader commits wake waiters and concurrent ready values invalidate the lease", async () => {
  const {run, executor, storage} = await start();
  const claim = async (key: string) => {
    const r = await run(1, "CACHE.FILL", key, "CLAIM", "500");
    if (r.kind !== "array" || r.value[1]?.kind !== "bulk") throw new Error("Missing claim token");
    return decodeUtf8(r.value[1].value);
  };
  const token = await claim("page");
  const wake = executor.fills.wait(encodeUtf8("page"), 500);
  expect(await run(3, "CACHE.FILL", "page", "COMMIT", token, "", "EX", "5")).toEqual(array([integer(1), bulk("")]));
  expect(executor.fills.size).toBe(0);
  expect(storage.transactions).toBe(0);
  await wake;
  expect(await run(4, "CACHE.FILL", "page", "CLAIM", "500")).toEqual(array([integer(0), bulk("")]));
  const lost = await claim("race");
  await run(5, "GETORSET", "race", "new", "PX", "10");
  expect(executor.fills.size).toBe(0);
  expect(await run(6, "CACHE.FILL", "race", "COMMIT", lost, "old", "STRICT")).toEqual(array([integer(0), bulk("new")]));
  expect(storage.syncs).toBe(1);
  expect((await run(16, "CACHE.FILL", "race", "COMMIT", lost, "old")).kind).toBe("error");
});

test("persistent cache entries survive restarts with no alarms and stale markers cannot remove a new fill", async () => {
  const {storage, run} = await start();
  await run(1, "GETORSET", "a", "permanent");
  expect(storage.values.size).toBe(1);
  expect(storage.alarmModes).toEqual([]);
  const restarted = await start(storage);
  expect(await restarted.run(2, "GET", "a")).toEqual(bulk("permanent"));
  expect(await restarted.run(2, "PTTL", "a")).toEqual(integer(-1));
  await restarted.run(3, "GETORSET", "b", "old", "PX", "1");
  await restarted.run(4, "GETORSET", "b", "new");
  expect(await restarted.fire(1000)).toBe(1);
  expect(storage.alarm).toBeNull();
  const fresh = await start(storage);
  expect(await fresh.run(1001, "DBSIZE")).toEqual(integer(2));
  expect(await fresh.run(1002, "GET", "b")).toEqual(bulk("new"));
  await fresh.run(1003, "FLUSHDB");
  expect(storage.values.size).toBe(0);
});

test("fast fills respect existing strings, collections and counters in one keyspace", async () => {
  const {storage, run} = await start();
  await run(1, "SET", "k", "old", "PX", "50");
  expect(await run(2, "GETORSET", "k", "v")).toEqual(array([integer(0), bulk("old")]));
  await run(2, "HSET", "h", "x", "1");
  expect((await run(3, "GETORSET", "h", "v")).kind).toBe("error");
  expect(storage.values.size).toBe(0);
  await run(51, "GETORSET", "k", "xyz", "PX", "200");
  expect(storage.values.size).toBe(2);
  expect(await run(52, "COPY", "k", "copy")).toEqual(integer(1));
  expect(await run(52, "GET", "copy")).toEqual(bulk("xyz"));
  expect(await run(52, "APPEND", "k", "!")).toEqual(integer(4));
  expect(await run(53, "GET", "k")).toEqual(bulk("xyz!"));
  expect(await run(53, "PTTL", "k")).toEqual(integer(198));
  expect(storage.values.size).toBe(0);
  await run(54, "GETORSET", "q", "2", "PX", "100");
  expect(await run(55, "RATELIMIT", "q", "3", "100")).toEqual(result(1, 3, 0, 154));
  await run(56, "RATELIMIT", "ip", "3", "100");
  expect(await run(57, "GETORSET", "ip", "invalid")).toEqual(array([integer(0), bulk("1")]));
  expect(await run(58, "GET", "q")).toEqual(bulk("3"));
});

test("transactions, invalid flags, sliced byte views and rejected writes preserve cache boundaries", async () => {
  const {storage, run, executor, expiry} = await start();
  for (const args of [["GETORSET", "k", "v", "EX", "1", "BAD"], ["GETORSET", "k", "v", "STRICT", "STRICT"],
    ["CACHE.FILL", "k", "CLAIM", "3", "BAD"], ["CACHE.FILL", "k", "COMMIT", "abc", "value", "BAD"]]) {
    expect((await run(1, ...args)).kind).toBe("error");
  }
  expect(storage.values.size).toBe(0);
  expect(executor.fills.size).toBe(0);
  const bytes = new Uint8Array([99, 0, 255, 1, 99]);
  const fill = [encodeUtf8("GETORSET"), encodeUtf8("b"), bytes.subarray(1, 4)];
  executor.request([fill], 2, false);
  await expiry.flush();
  const stored = [...storage.values.values()][0] as {value: Uint8Array};
  expect(stored.value.buffer.byteLength).toBe(3);
  expect(await run(3, "GET", "b")).toEqual(bulk(bytes.subarray(1, 4)));
  const multi = executor.request([["GETORSET", "sql", "v"], ["GET", "sql"]].map(a => a.map(encodeUtf8)), 4, true);
  expect(multi).toEqual(array([array([integer(1), bulk("v")]), bulk("v")]));
  expect(storage.values.size).toBe(1);
  storage.reject = true;
  await expect(run(5, "GETORSET", "fail", "v")).rejects.toThrow("storage backpressure");
});
