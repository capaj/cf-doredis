import { expect, test } from "bun:test";
import { rateLimitArgs } from "../sdk/native";
import { Executor } from "../src/executor";
import { Expiry, GC_BATCH } from "../src/expiry";
import { FastLimits } from "../src/limits";
import { Meter } from "../src/meter";
import { Store } from "../src/store";
import { array, bulk, encodeUtf8, integer, type Reply } from "../src/types";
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
  const store = new Store(sql, Date.now, "integer", new FastLimits(storage, meter));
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
