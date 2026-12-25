import { expect, test } from "bun:test";
import { getOrSetCall, loadCache, rateLimitArgs } from "../sdk/native";
import { registry } from "../src/commands";
import { Executor } from "../src/executor";
import { Expiry, GC_BATCH } from "../src/expiry";
import { FastStrings } from "../src/fast-strings";
import { keyHash } from "../src/meta";
import { Meter } from "../src/meter";
import type { SqlBinding, SqlRow, SqlRowShape } from "../src/schema";
import { Store } from "../src/store";
import { array, bulk, decodeUtf8, encodeUtf8, integer, type Reply } from "../src/types";
import { FakeSqlStorage } from "./sqlite-adapter";

class CountedSql extends FakeSqlStorage {
  edits = 0;

  override exec<T extends SqlRowShape = SqlRow>(query: string, ...bindings: SqlBinding[]) {
    if (!/^\s*SELECT\b/i.test(query)) this.edits++;
    return super.exec<T>(query, ...bindings);
  }
}

class Storage {
  values = new Map<string, unknown>();
  alarm: number | null = null;
  alarmModes: boolean[] = [];
  alarmClears: boolean[] = [];
  confirmed = 0;
  syncs = 0;
  fastPuts = 0;
  transactions = 0;
  reject = false;
  readonly sql = new CountedSql();

  readonly kv: SyncKvStorage = {
    get: <T>(key: string) => this.values.get(key) as T | undefined,
    put: (key, value) => { this.confirmed++; this.values.set(key, value) },
    delete: key => { this.confirmed++; return this.values.delete(key) },
    list: <T>({ prefix = "", start = "", startAfter = "", reverse, limit }: SyncKvListOptions = {}) => {
      const keys = [...this.values.keys()].filter(k => k.startsWith(prefix) && k >= start && k > startAfter).sort();
      return (reverse ? keys.reverse() : keys).slice(0, limit).map(k => [k, this.values.get(k)] as [string, T]);
    },
  };

  async put(values: Record<string, unknown>, options: {allowUnconfirmed: true}) {
    expect(options.allowUnconfirmed).toBe(true);
    if (this.reject) throw new Error("storage backpressure");
    this.fastPuts++;
    for (const [k, v] of Object.entries(values)) this.values.set(k, v);
  }

  async delete(keys: string[], options: {allowUnconfirmed: true}) {
    expect(options.allowUnconfirmed).toBe(true);
    if (this.reject) throw new Error("storage backpressure");
    return keys.filter(k => this.values.delete(k)).length;
  }

  async sync() { this.syncs++; }
  async getAlarm() { return this.alarm; }
  async setAlarm(time: number, options?: {allowUnconfirmed: boolean}) {
    this.alarm = time;
    this.alarmModes.push(!!options?.allowUnconfirmed);
  }
  async deleteAlarm(options?: {allowUnconfirmed: boolean}) {
    this.alarm = null;
    this.alarmClears.push(!!options?.allowUnconfirmed);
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
    const count = store.sweep(at, GC_BATCH, run => storage.atomic(run));
    await expiry.fired();
    return count;
  }
  return {storage, meter, store, executor, expiry, run, fire};
}

const result = (...values: number[]) => array(values.map(integer));

test("SET and INCR use a single unconfirmed put, with explicit confirmation on either operation", async () => {
  const {storage, meter, run} = await start();
  await run(1, "SET", "count", "41");
  expect(await run(2, "INCR", "count")).toEqual(integer(42));
  expect(await run(3, "INCR", "STRICT")).toEqual(integer(1));
  await run(4, "SET", "literal", "STRICT");
  expect(storage.fastPuts).toBe(4);
  expect(storage.transactions).toBe(0);
  expect(storage.alarmModes).toEqual([]);
  expect(meter.kvWrites).toBe(4);
  expect(await run(5, "SET", "count", "20", "GET", "strict")).toEqual(bulk("42"));
  expect(await run(6, "INCR", "count", "STRICT")).toEqual(integer(21));
  expect(storage.transactions).toBe(2);
  expect(storage.fastPuts).toBe(4);
  expect(await run(7, "INCR", "count")).toEqual(integer(22));
  expect(await run(8, "GET", "literal")).toEqual(bulk("STRICT"));
  expect(storage.fastPuts).toBe(5);
  expect(storage.values.size).toBe(3);
});

test("conditional or identical SETs preserve prior values, expiry and strict confirmation", async () => {
  const {storage, run, meter} = await start();
  expect(await run(1, "SET", "k", "1", "XX")).toEqual({kind: "null"});
  expect(await run(2, "SET", "k", "1", "GET", "PX", "1100", "NX")).toEqual({kind: "null"});
  expect(await run(3, "SET", "k", "2", "NX", "GET", "STRICT")).toEqual(bulk("1"));
  await run(4, "SET", "k", "1", "KEEPTTL", "STRICT");
  await run(5, "SET", "k", "1", "KEEPTTL");
  expect(storage.syncs).toBe(2);
  expect(meter.kvWrites).toBe(2);
  expect(await run(6, "SET", "k", "2", "XX", "KEEPTTL", "GET")).toEqual(bulk("1"));
  expect(await run(7, "INCR", "k")).toEqual(integer(3));
  expect(await run(8, "PTTL", "k")).toEqual(integer(1094));
  expect(meter.kvWrites).toBe(4);
  expect(storage.alarmModes).toEqual([true]);
  expect(await run(9, "SET", "k", "4", "GET")).toEqual(bulk("3"));
  expect(storage.values.size).toBe(1);
  expect(await run(10, "PTTL", "k")).toEqual(integer(-1));
});

test("TTL refreshes reuse one cleanup marker within a second and keep exact millisecond expiry", async () => {
  const {storage, run, meter} = await start();
  await run(1, "SET", "k", "x", "PX", "1000");
  for (let i = 2; i < 100; i++) await run(i, "SET", "k", "x", "PX", "1000");
  expect(meter.kvWrites).toBe(100);
  expect(storage.values.size).toBe(2);
  expect(storage.alarm).toBe(2000);
  expect(await run(101, "PTTL", "k")).toEqual(integer(998));
  await run(102, "SET", "k", "y", "EXAT", "10");
  expect(meter.kvWrites).toBe(103);
  expect(storage.values.size).toBe(2);
  await run(103, "SET", "k", "z", "PXAT", "2501", "STRICT");
  const reboot = await start(storage);
  expect(await reboot.fire(2000)).toBe(0);
  expect(storage.alarm).toBe(3000);
  expect(await reboot.run(2500, "GET", "k")).toEqual(bulk("z"));
  expect(await reboot.run(2501, "GET", "k")).toEqual({kind: "null"});
  expect(await reboot.run(2502, "INCR", "k")).toEqual(integer(1));
  expect(await reboot.fire(3000)).toBe(1);
  expect(await reboot.run(3001, "GET", "k")).toEqual(bulk("1"));
  expect(storage.alarm).toBeNull();
  await reboot.run(3010, "SET", "k", "2", "EX", "3");
  expect(await reboot.run(3011, "SET", "k", "x", "PXAT", "1", "GET")).toEqual(bulk("2"));
  expect(storage.values.size).toBe(0);
});

test("SETEX and PSETEX share the fast path with SET and stay on it when mixed", async () => {
  const {storage, run, meter} = await start();
  expect(await run(1, "SETEX", "k", "5", "a")).toEqual({kind: "simple", value: "OK"});
  await run(3, "SET", "k", "b", "EX", "5");
  await run(4, "PSETEX", "k", "4500", "c");
  expect(await run(5, "GET", "k")).toEqual(bulk("c"));
  expect(storage.transactions).toBe(0);
  expect(storage.fastPuts).toBe(3);
  expect(await run(6, "PTTL", "k")).toEqual(integer(4498));
  expect(storage.alarmModes).toEqual([true, true]);
  expect(storage.values.size).toBe(2);
  expect(meter.kvWrites).toBe(6);
  for (const args of [["SETEX", "k", "0", "x"], ["PSETEX", "k", "junk", "x"], ["SETEX", "k", "5", "x", "junk"],
    ["SETEX", "k", "5"], ["PSETEX", "k", "5", "x", "STRICT", "STRICT"]]) {
    expect((await run(7, ...args)).kind).toBe("error");
  }
  expect(await run(8, "GET", "k")).toEqual(bulk("c"));
  expect(storage.fastPuts).toBe(3);
  expect(await run(4504, "GET", "k")).toEqual({kind: "null"});
});

test("strict SETEX waits for confirmation and the next default SETEX moves a SQL value once", async () => {
  const {storage, run} = await start();
  await run(1, "SETEX", "k", "5", "a", "STRICT");
  expect(storage.values.size).toBe(0);
  expect(storage.transactions).toBe(1);
  expect(storage.alarmModes).toEqual([false]);
  await run(2, "PSETEX", "k", "6000", "b");
  expect(storage.transactions).toBe(2);
  expect(storage.fastPuts).toBe(0);
  await run(3, "SETEX", "k", "7", "c");
  expect(storage.transactions).toBe(2);
  expect(storage.fastPuts).toBe(1);
  await run(4, "PSETEX", "k", "7000", "d", "strict");
  expect(storage.transactions).toBe(3);
  const reboot = await start(storage);
  expect(await reboot.run(5, "GET", "k")).toEqual(bulk("d"));
  expect(await reboot.run(6, "PTTL", "k")).toEqual(integer(6998));
  await run(7, "SETEX", "literal", "5", "STRICT");
  expect(await run(8, "GET", "literal")).toEqual(bulk("STRICT"));
});

test("separate expiry commands edit a fast value in place without waiting for confirmation", async () => {
  const {storage, run, meter} = await start();
  await run(1, "SET", "k", "1");
  const steps: [writes: number, reply: Reply, ...args: string[]][] = [
    [2, integer(1), "EXPIRE", "k", "5"],
    [1, integer(2), "INCR", "k"],
    [1, integer(1), "PEXPIRE", "k", "5500"],
    [3, integer(1), "EXPIREAT", "k", "9"],
    [0, integer(1), "EXPIREAT", "k", "9"],
    [0, bulk("2"), "GETEX", "k", "PXAT", "9000"],
    [3, bulk("2"), "GETEX", "k", "PX", "3000"],
    [0, integer(2999), "PTTL", "k"],
    [0, bulk("2"), "GETEX", "k"],
    [2, integer(1), "PERSIST", "k"],
    [0, integer(0), "PERSIST", "k"],
    [0, integer(-1), "TTL", "k"],
    [2, integer(1), "PEXPIREAT", "k", "7000"],
    [1, {kind: "simple", value: "OK"}, "SET", "k", "3", "KEEPTTL"],
  ];
  for (const [i, [writes, reply, ...args]] of steps.entries()) {
    const before = meter.kvWrites;
    expect([args, await run(i + 2, ...args)]).toEqual([args, reply]);
    expect([args, meter.kvWrites - before]).toEqual([args, writes]);
  }
  expect([storage.transactions, storage.confirmed, storage.syncs]).toEqual([0, 0, 0]);
  expect(storage.alarmModes).toEqual([true, true]);
  expect(storage.alarm).toBe(4000);
  expect(storage.values.size).toBe(2);
  const reboot = await start(storage);
  expect(await reboot.fire(4000)).toBe(0);
  expect(storage.alarm).toBe(7000);
  expect(await reboot.run(6999, "GET", "k")).toEqual(bulk("3"));
  expect(await reboot.run(7000, "GET", "k")).toEqual({kind: "null"});
  expect(await reboot.fire(7000)).toBe(1);
  expect(storage.values.size).toBe(0);
  expect(storage.alarm).toBeNull();
});

test("expiry flags, missing keys and past deadlines need no transaction either", async () => {
  const {storage, run} = await start();
  await run(1, "SET", "k", "x");
  for (const [reply, ...args] of [
    [0, "EXPIRE", "k", "5", "XX"], [0, "EXPIRE", "k", "5", "GT"], [1, "EXPIRE", "k", "5", "NX"],
    [0, "PEXPIRE", "k", "6000", "NX"], [0, "EXPIRE", "k", "6", "LT"], [1, "EXPIRE", "k", "6", "xx", "gt"],
    [1, "EXPIREAT", "k", "4", "LT"], [0, "EXPIRE", "none", "5"], [0, "PERSIST", "none"],
  ] as [number, ...string[]][]) expect([args, await run(2, ...args)]).toEqual([args, integer(reply)]);
  expect(await run(2, "GETEX", "none", "EX", "5")).toEqual({kind: "null"});
  expect(storage.fastPuts).toBe(4);
  expect(await run(3999, "GET", "k")).toEqual(bulk("x"));
  expect(await run(4000, "EXPIRE", "k", "5")).toEqual(integer(0));
  expect(await run(4000, "TTL", "k")).toEqual(integer(-2));
  expect(storage.values.size).toBe(0);
  for (const args of [["EXPIRE", "k", "0"], ["PEXPIREAT", "k", "1", "LT"], ["GETEX", "k", "PXAT", "1"]]) {
    await run(4001, "SET", "k", "x", "EX", "5");
    expect(await run(4002, ...args)).toEqual(args[0] === "GETEX" ? bulk("x") : integer(1));
    expect(storage.values.size).toBe(0);
  }
  expect([storage.transactions, storage.confirmed, storage.syncs]).toEqual([0, 0, 0]);
  await run(4003, "SET", "k", "x");
  storage.reject = true;
  await expect(run(4004, "EXPIRE", "k", "5")).rejects.toThrow("storage backpressure");
  await expect(run(4005, "EXPIRE", "k", "0")).rejects.toThrow("storage backpressure");
});

test("strict expiry commands wait for confirmation and keep the value on the fast path", async () => {
  const {storage, run} = await start();
  await run(1, "SET", "k", "1");
  expect(await run(2, "EXPIRE", "k", "5", "NX", "STRICT")).toEqual(integer(1));
  expect([storage.transactions, storage.confirmed, storage.syncs]).toEqual([1, 2, 1]);
  expect(storage.alarmModes).toEqual([false]);
  expect(await run(3, "INCR", "k")).toEqual(integer(2));
  expect(storage.fastPuts).toBe(2);
  for (const [i, [reply, ...args]] of ([
    [integer(0), "EXPIRE", "k", "9", "NX", "strict"], [integer(0), "PERSIST", "none", "STRICT"],
    [bulk("2"), "GETEX", "k", "STRICT"],
  ] as [Reply, ...string[]][]).entries()) {
    expect(await run(4, ...args)).toEqual(reply);
    expect(storage.syncs).toBe(i + 2);
  }
  expect(storage.confirmed).toBe(2);
  expect(await run(5, "PEXPIREAT", "k", "5002", "STRICT")).toEqual(integer(1));
  expect(storage.confirmed).toBe(3);
  expect(await run(6, "GETEX", "k", "PX", "9000", "STRICT")).toEqual(bulk("2"));
  expect(await run(7, "PTTL", "k")).toEqual(integer(8999));
  expect(await run(8, "PERSIST", "k", "STRICT")).toEqual(integer(1));
  expect(storage.values.size).toBe(1);
  for (const args of [["EXPIRE", "k", "5", "STRICT", "STRICT"], ["PERSIST", "k", "junk"], ["EXPIRE", "k", "STRICT"],
    ["PERSIST", "k", "STRICT", "STRICT"], ["GETEX", "k", "STRICT", "EX", "5"], ["GETEX", "k", "EX", "STRICT"]]) {
    expect((await run(9, ...args)).kind).toBe("error");
  }
  await run(10, "SET", "STRICT", "x", "EX", "5");
  expect(await run(11, "PERSIST", "STRICT")).toEqual(integer(1));
  expect(await run(12, "GETEX", "STRICT")).toEqual(bulk("x"));
  expect(await run(13, "PTTL", "k")).toEqual(integer(-1));

  await run(14, "EXPIRE", "k", "5");
  const {confirmed} = storage;
  expect(await run(15, "DEL", "k")).toEqual(integer(1));
  expect(storage.confirmed - confirmed).toBe(2);
});

test("changing an expiry never moves a value between KV and SQL", async () => {
  const {storage, run, store, executor} = await start();
  const long = "x".repeat(1501);
  await run(1, "SET", "strict", "x", "STRICT");
  await run(1, "HSET", "hash", "f", "v");
  await run(1, "SET", long, "x");
  for (let i = 0; i < 2; i++) {
    await run(1, "INCRBY", "sql", "5");
    for (const key of ["strict", "hash", long, "sql"]) {
      const before = storage.transactions;
      expect(await run(2, "EXPIRE", key, "5")).toEqual(integer(1));
      expect(storage.transactions - before).toBe(1);
    }
  }
  expect(await run(3, "GETEX", "sql", "PERSIST")).toEqual(bulk("10"));
  expect(storage.values.size).toBe(0);
  expect(await run(3, "TTL", "hash")).toEqual(integer(5));

  await run(4, "SET", "k", "x", "PX", "900");
  const multi = [["EXPIRE", "k", "5"], ["PTTL", "k"], ["PERSIST", "k"], ["PTTL", "k"], ["GETEX", "k", "PX", "2000"]];
  expect(executor.request(multi.map(args => args.map(encodeUtf8)), 5, true)).toEqual(
    array([integer(1), integer(5000), integer(1), integer(-1), bulk("x")]));
  expect(storage.values.size).toBe(2);
  const confirmed = storage.confirmed;
  for (const deadline of [null, 9000, 1]) {
    expect(() => storage.atomic(() => {
      store.expireAt(encodeUtf8("k"), deadline);
      throw new Error("cancel");
    })).toThrow("cancel");
    store.rollback();
  }
  expect(storage.confirmed).toBeGreaterThan(confirmed);
  expect(await run(6, "PTTL", "k")).toEqual(integer(1999));
  expect(await run(2005, "GET", "k")).toEqual({kind: "null"});
});

test("a new expiry keeps a rate-limit counter counting and moves markers from older versions", async () => {
  const {storage, run, fire} = await start();
  await run(1, "RATELIMIT", "ip", "5", "100");
  expect(await run(2, "PEXPIRE", "ip", "2000")).toEqual(integer(1));
  expect(await run(3, "RATELIMIT", "ip", "5", "100")).toEqual(result(1, 5, 3, 2002));
  const prefix = "cf-doredis:limit:v1:", id = btoa("legacy");
  storage.values.set(prefix + "k:" + id, {value: encodeUtf8("40"), reset: 1234});
  storage.values.set(prefix + "t:" + "1234".padStart(16, "0") + id, true);
  expect(await run(4, "PEXPIRE", "legacy", "2100")).toEqual(integer(1));
  expect(storage.values.size).toBe(4);
  expect([storage.transactions, storage.confirmed]).toEqual([0, 0]);
  expect(await fire(1000)).toBe(0);
  expect(await run(2001, "RATELIMIT", "ip", "5", "100")).toEqual(result(1, 5, 2, 2002));
  expect(await run(2002, "RATELIMIT", "ip", "5", "100")).toEqual(result(1, 5, 4, 2102));
  expect(await run(2103, "GET", "legacy")).toEqual(bulk("40"));
  expect(await run(2104, "GET", "legacy")).toEqual({kind: "null"});
  expect(await fire(3000)).toBe(3);
  expect(storage.values.size).toBe(0);
});

const READS = `GET s|MGET s q kept|STRLEN q|GETRANGE s 0 -1|SUBSTR q 0 -1|EXISTS s q h l set z|TOUCH h z|TYPE h|TTL h|PTTL s
  |KEYS *|SCAN 0 COUNT 100|DBSIZE|RANDOMKEY|PING|ECHO hi|TIME
  |HGET h a|HMGET h a x|HLEN h|HEXISTS h a|HKEYS h|HVALS h|HGETALL h|HSTRLEN h a|HRANDFIELD h 5|HSCAN h 0
  |LLEN l|LRANGE l 0 -1|LINDEX l 0|LPOS l a
  |SMEMBERS set|SISMEMBER set a|SMISMEMBER set a x|SCARD set|SRANDMEMBER set 5|SSCAN set 0
  |SINTER set kept|SINTERCARD 2 kept set|SUNION kept set|SDIFF kept set
  |ZSCORE z a|ZMSCORE z a x|ZCARD z|ZCOUNT z -inf +inf|ZRANK z b|ZREVRANK z a|ZRANDMEMBER z 5|ZSCAN z 0
  |ZRANGE z 0 -1|ZREVRANGE z 0 -1|ZRANGEBYSCORE z 1 2|ZREVRANGEBYSCORE z 2 1|ZRANGEBYLEX z - +|ZREVRANGEBYLEX z + -`
  .split("|").map(line => line.trim().split(" "));

test("every read command replies without a transaction or a write and treats expired keys as missing", async () => {
  expect(READS.map(([name]) => name!.toLowerCase()).sort())
    .toEqual([...registry.values()].filter(spec => !spec.write).map(spec => spec.name).sort());
  const {storage, run, fire, executor} = await start();
  const empty = await start();
  for (const db of [run, empty.run]) await db(1, "SADD", "kept", "a", "c");
  await run(1, "SET", "s", "x", "PX", "500");
  await run(1, "SET", "q", "x", "PX", "500", "STRICT");
  for (const line of ["HSET h a 1 b 2", "RPUSH l a b", "SADD set a b", "ZADD z 1 a 2 b"]) {
    const args = line.split(" ");
    await run(1, ...args);
    await run(1, "PEXPIRE", args[1]!, "500");
  }
  const work = () => [storage.transactions, storage.confirmed, storage.syncs, storage.fastPuts, storage.sql.edits];
  const before = work();
  for (const args of READS) {
    const live = await run(500, ...args);
    const missing = await empty.run(501, ...args);
    expect([args, live.kind]).not.toEqual([args, "error"]);
    if (!["PING", "ECHO", "TIME", "RANDOMKEY"].includes(args[0]!)) expect([args, live]).not.toEqual([args, missing]);
    expect([args, await run(501, ...args)]).toEqual([args, missing]);
  }
  const batch = READS.map(args => args.map(encodeUtf8));
  expect(executor.request(batch, 501, true)).toEqual(empty.executor.request(batch, 501, true));
  expect(work()).toEqual(before);
  executor.request([...batch, ["DEL", "none"].map(encodeUtf8)], 501, true);
  expect(storage.transactions).toBe(before[0]! + 1);
  expect(await fire(1000)).toBe(6);
  for (const table of ["meta", "hash", "list", "sett", "zset"]) {
    const rows = `SELECT count(*) AS n FROM ${table}`;
    expect([table, storage.sql.exec(rows).one().n]).toEqual([table, empty.storage.sql.exec(rows).one().n]);
  }
  expect(storage.values.size).toBe(0);
});

test("a write that follows a read of an expired key starts from nothing", async () => {
  const key = encodeUtf8("k");
  for (const line of [
    "HSET k old 1|EXISTS k|HLEN k|HSET k new 2|HGETALL k|HLEN k",
    "HSET k old 1|EXISTS k|SADD k new|TYPE k|SMEMBERS k|DEL k|HSET k new 2|HGETALL k",
    "RPUSH k old|LRANGE k 0 -1|RPUSH k new|LRANGE k 0 -1|LLEN k",
    "SADD k old|TYPE k|SADD k new|SMEMBERS k|SCARD k",
    "SADD k old|SMEMBERS k|SUNIONSTORE copy k|EXISTS copy|SADD k new|SUNION k copy",
    "ZADD k 1 old|ZCARD k|ZADD k 2 new|ZRANGE k 0 -1|ZCARD k",
    "SET k old|STRLEN k|APPEND k new|GET k|PTTL k",
    "SET k 5|EXISTS k|INCR k|PTTL k|GET k",
    "SET k 5 STRICT|EXISTS k|INCR k|PTTL k|GET k",
    "SET k old STRICT|TTL k|HSET k new 2|HGETALL k",
    "HSET k old 1|HLEN k|PERSIST k|EXPIRE k 9|EXISTS k|RENAME k copy|DBSIZE",
  ]) {
    const [create, ...commands] = line.split("|").map(part => part.split(" ").map(arg => arg === "k" ? key : encodeUtf8(arg)));
    for (const transactional of [false, true]) {
      const [used, fresh] = [await start(), await start()];
      used.executor.request([create!, ["PEXPIRE", "k", "500"].map(encodeUtf8)], 1, false);
      await used.expiry.flush();
      const replies = [used, fresh].map(db => db.executor.request(commands, 501, transactional));
      expect([line, replies[0]]).toEqual([line, replies[1]]);
      await used.expiry.flush();
      await used.fire(1000);
      for (const command of [["DBSIZE"], ["KEYS", "*"], ["HGETALL", "k"], ["SMEMBERS", "k"]]) {
        expect([line, await used.run(1001, ...command)]).toEqual([line, await fresh.run(1001, ...command)]);
      }
    }
  }
});

test("SCAN commands store a cursor only when another page follows", async () => {
  const {storage, run} = await start();
  const members = Array.from({length: 12}, (_, i) => String(i));
  for (const [command, key] of [["HSET", "h"], ["SADD", "set"], ["ZADD", "z"]]) await run(1, command!, key!, ...members);
  const {transactions} = storage;
  const cursors = () => storage.sql.exec("SELECT count(*) AS n FROM scan_cursor").one().n;
  async function page(at: number, prefix: string, cursor: string, count: number) {
    const reply = await run(at, ...prefix.split(" "), cursor, "COUNT", String(count));
    if (reply.kind !== "array" || reply.value[0]?.kind !== "bulk" || reply.value[1]?.kind !== "array") throw new Error("Bad page");
    return {cursor: decodeUtf8(reply.value[0].value), items: reply.value[1].value};
  }
  for (const prefix of ["SCAN", "HSCAN h", "SSCAN set", "ZSCAN z"]) {
    const {edits} = storage.sql;
    const whole = await page(2, prefix, "0", 100);
    expect([prefix, whole.cursor, storage.sql.edits - edits]).toEqual([prefix, "0", 0]);
    const first = await page(2, prefix, "0", 2);
    expect(first.cursor).not.toBe("0");
    expect(cursors()).toBe(1);
    const rest = await page(70_000, prefix, first.cursor, 100);
    expect([prefix, rest.cursor, ...first.items, ...rest.items]).toEqual([prefix, "0", ...whole.items]);
    expect(cursors()).toBe(0);
  }
  const idle = await page(100_000, "SCAN", "0", 1);
  await page(170_000, "HSCAN h", "0", 100);
  expect(cursors()).toBe(1);
  await page(170_000, "HSCAN h", "0", 2);
  expect(cursors()).toBe(1);
  expect(await run(170_000, "SCAN", idle.cursor)).toEqual({kind: "error", value: "ERR scan cursor expired"});
  expect(storage.transactions).toBe(transactions);
});

test("SQL strings move once on successful default mutation, preserving TTL and 64-bit precision", async () => {
  const {storage, run} = await start();
  await run(1, "SET", "counter", "9223372036854775805", "PXAT", "9000", "STRICT");
  expect(await run(2, "SET", "counter", "ignored", "NX")).toEqual({kind: "null"});
  expect(storage.values.size).toBe(0);
  expect(await run(3, "INCR", "counter")).toEqual(integer(9223372036854775806n));
  expect(storage.values.size).toBe(2);
  expect(storage.fastPuts).toBe(0);
  expect(await run(4, "INCR", "counter")).toEqual(integer(9223372036854775807n));
  expect(storage.fastPuts).toBe(1);
  expect((await run(5, "INCR", "counter")).kind).toBe("error");
  expect(await run(6, "GET", "counter")).toEqual(bulk("9223372036854775807"));
  expect(await run(7, "PTTL", "counter")).toEqual(integer(8993));
  expect(await run(8, "DBSIZE")).toEqual(integer(1));
  await run(9, "INCR", "sql", "STRICT");
  expect(await run(10, "SET", "sql", "007", "GET")).toEqual(bulk("1"));
  expect((await run(11, "INCR", "sql")).kind).toBe("error");
  expect(await run(12, "GET", "sql")).toEqual(bulk("007"));
  expect(storage.fastPuts).toBe(1);
  expect(await run(13, "DBSIZE")).toEqual(integer(2));
});

test("INCR keeps the original marker on a pre-upgrade cache entry until SET changes its TTL", async () => {
  const storage = new Storage();
  const id = btoa("legacy");
  const prefix = "cf-doredis:limit:v1:";
  storage.values.set(prefix + "k:" + id, {value: encodeUtf8("40"), reset: 1234});
  const marker = prefix + "t:" + "1234".padStart(16, "0") + id;
  storage.values.set(marker, true);
  const {run, meter} = await start(storage);
  expect(await run(1, "INCR", "legacy")).toEqual(integer(41));
  expect(await run(2, "PTTL", "legacy")).toEqual(integer(1232));
  expect(meter.kvWrites).toBe(1);
  expect(storage.values.has(marker)).toBe(true);
  await run(3, "SET", "legacy", "42", "PXAT", "2200");
  expect(storage.values.has(marker)).toBe(false);
  expect(storage.values.size).toBe(2);
  const reboot = await start(storage);
  expect(await reboot.fire(2000)).toBe(0);
  expect(await reboot.run(2199, "GET", "legacy")).toEqual(bulk("42"));
  expect(await reboot.run(2200, "GET", "legacy")).toEqual({kind: "null"});
  expect(await reboot.fire(3000)).toBe(1);
  expect(storage.values.size).toBe(0);
});

test("invalid SET and INCR, wrong types and aborted transactions cannot mutate a value", async () => {
  const {storage, run, executor} = await start();
  await run(1, "HSET", "h", "field", "original");
  for (const args of [["INCR", "h"], ["SET", "h", "x", "GET"], ["SET", "k", "v", "STRICT", "STRICT"],
    ["SET", "k", "v", "EX", "0"], ["SET", "k", "v", "NX", "XX"], ["INCR", "k", "junk"]]) {
    expect((await run(2, ...args)).kind).toBe("error");
  }
  const multi = (...args: string[][]) => executor.request(args.map(argv => argv.map(encodeUtf8)), 3, true);
  expect(multi(["SET", "k", "1"], ["INCR", "k", "1"])).toMatchObject({kind:"error", value:expect.stringContaining("EXECABORT")});
  expect(await run(4, "GET", "k")).toEqual({kind: "null"});
  expect(await run(5, "HGET", "h", "field")).toEqual(bulk("original"));
  expect(multi(["SET", "h", "1", "STRICT"], ["INCR", "h"], ["INCR", "h", "STRICT"]))
    .toEqual(array([{kind:"simple", value:"OK"}, integer(2), integer(3)]));
  const long = "x".repeat(1501);
  await run(6, "SET", long, "8");
  expect(await run(7, "INCR", long)).toEqual(integer(9));
  expect(storage.values.size).toBe(0);
  storage.reject = true;
  await expect(run(8, "SET", "k", "new")).rejects.toThrow("storage backpressure");
  await expect(run(9, "INCR", "m")).rejects.toThrow("storage backpressure");
});

test("successful fast writes invalidate competing cache leases and failed conditions leave them live", async () => {
  const {run, executor} = await start();
  for (const [command, key, ...params] of [["SET", "a", "new"], ["INCR", "b"]] as const) {
    const bytes = encodeUtf8(key);
    executor.fills.claim(bytes, 1, 1000);
    await run(2, "SET", key, "ignored", "XX");
    expect(executor.fills.has(bytes)).toBe(true);
    await run(3, command, key, ...params);
    expect(executor.fills.has(bytes)).toBe(false);
  }
  for (const args of [["EXPIRE", "a", "5"], ["PERSIST", "a"], ["GETEX", "a", "EX", "5"]]) {
    const bytes = encodeUtf8("a");
    executor.fills.claim(bytes, 4, 1000);
    for (const unchanged of [["EXPIRE", "a", "-5", "GT"], ["GETEX", "a"], ["GETEX", "a", "STRICT"]]) {
      await run(5, ...unchanged);
      expect(executor.fills.has(bytes)).toBe(true);
    }
    await run(6, ...args);
    expect(executor.fills.has(bytes)).toBe(false);
  }
});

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
  await run(1, "SET", "ip", "3", "PX", "20", "STRICT");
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
  await run(1, "SET", "normal", "n", "PX", "20", "STRICT");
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
  expect(storage.values.size).toBe(2);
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
  await run(1, "SET", "k", "old", "PX", "50", "STRICT");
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

const kib = (label: string) => label.padEnd(1024, ".");
const neighbours = Array.from({length: 512}, (_, i) => "item:" + i)
  .filter(key => (keyHash(encodeUtf8(key)) & 15) === 0).slice(0, 9);

test("decimal and binary kilobytes share records only within the configured bounds", async () => {
  const {storage, meter, run} = await start();
  for (const [i, length] of [928, 1000, 1024, 1088, 927, 1089].entries()) {
    await run(1, "SET", neighbours[i]!, "v".repeat(length));
  }
  expect(storage.values.size).toBe(3);
  expect(meter.kvWrites).toBe(6);
  const key = neighbours[1]!;
  await run(2, "SET", key, "x".repeat(1000), "NX");
  await run(3, "SET", key, "v".repeat(1000));
  expect(meter.kvWrites).toBe(6);
  expect(await run(4, "SET", key, kib("new"), "XX", "GET")).toEqual(bulk("v".repeat(1000)));
  expect(meter.kvWrites).toBe(7);
  expect(storage.values.size).toBe(3);
});

test("four 1 KiB strings share a KV record and survive holes, growth and a cold start", async () => {
  const {storage, meter, run} = await start();
  for (const key of neighbours) await run(1, "SET", key, kib(key));
  expect(storage.values.size).toBe(3);
  expect(storage.fastPuts).toBe(9);
  expect(storage.transactions).toBe(0);
  expect(meter.kvWrites).toBe(9);
  const a = neighbours[0]!, b = neighbours[1]!, last = neighbours[8]!;
  expect(await run(2, "DEL", a)).toEqual(integer(1));
  const cold = await start(storage);
  expect(await cold.run(3, "SET", last, kib("new"), "XX", "GET")).toEqual(bulk(kib(last)));
  await cold.run(4, "SET", a, kib("back"));
  expect(cold.meter.kvWrites).toBe(2);
  expect(storage.values.size).toBe(3);
  await cold.run(5, "SET", b, "x".repeat(4096));
  expect(cold.meter.kvWrites).toBe(4);
  expect(storage.values.size).toBe(4);
  const fresh = await start(storage);
  for (const key of neighbours) {
    const value = key === last ? kib("new") : key === a ? kib("back") : key === b ? "x".repeat(4096) : kib(key);
    expect(await fresh.run(6, "GET", key)).toEqual(bulk(value));
  }
  expect(await fresh.run(7, "DBSIZE")).toEqual(integer(9));
  expect(fresh.meter.kvWrites).toBe(0);
  expect(storage.alarmModes).toEqual([]);
});

test("cleanup of fast keys never opens a transaction or waits for confirmation", async () => {
  const {storage, run, fire, meter} = await start();
  const [a, b, c] = neighbours as [string, string, string];
  for (const key of [a, b]) await run(1, "SET", key, kib(key), "PX", "500");
  await run(1, "SET", c, kib(c));
  await run(1, "SET", "small", "x", "PX", "500");
  await run(1, "SET", "later", "x", "PX", "5000");
  await run(1, "RATELIMIT", "ip", "5", "500");
  storage.values.set("cf-doredis:limit:v1:t:0000000000001000" + btoa("later"), true);
  const writes = meter.kvWrites;
  expect(await fire(1000)).toBe(5);
  expect(meter.kvWrites - writes).toBe(9);
  expect(storage.alarm).toBe(6000);
  expect(await run(1001, "GET", c)).toEqual(bulk(kib(c)));
  expect(await run(1001, "GET", "later")).toEqual(bulk("x"));
  expect(storage.values.size).toBe(3);
  expect(await fire(6000)).toBe(1);
  expect(storage.alarm).toBeNull();
  expect(storage.values.size).toBe(1);
  expect(storage.alarmModes).toEqual([true, true]);
  expect(storage.alarmClears).toEqual([true]);
  expect([storage.transactions, storage.confirmed, storage.syncs]).toEqual([0, 0, 0]);
});

test("expired SQL rows still leave in one transaction and roll back together", async () => {
  const {storage, run, store, expiry} = await start();
  await run(1, "SET", "fast", "x", "PX", "500");
  await run(1, "HSET", "hash", "a", "1", "b", "2");
  await run(1, "PEXPIRE", "hash", "500");
  await run(1, "SET", "strict", "x", "PX", "500", "STRICT");
  const before = storage.transactions;
  const rows = () => storage.sql.exec("SELECT (SELECT count(*) FROM meta) + (SELECT count(*) FROM hash) AS n").one().n;
  const stored = rows();
  expect(() => store.sweep(1000, GC_BATCH, run => storage.atomic(() => {
    run();
    throw new Error("cancel");
  }))).toThrow("cancel");
  expect(rows()).toBe(stored);
  expect(store.sweep(1000, GC_BATCH, run => storage.atomic(run))).toBe(3);
  await expiry.fired();
  expect(storage.transactions - before).toBe(2);
  expect(rows()).toBe(0);
  expect(storage.values.size).toBe(0);
  expect(storage.alarm).toBeNull();
});

test("a failed cleanup reaches the alarm so Cloudflare retries it", async () => {
  const {storage, run, fire} = await start();
  await run(1, "SET", "k", "x", "PX", "500");
  storage.reject = true;
  await expect(fire(1000)).rejects.toThrow("storage backpressure");
  storage.reject = false;
  const reboot = await start(storage);
  expect(await reboot.run(1001, "GET", "k")).toEqual({kind: "null"});
  expect(await reboot.fire(1002)).toBe(1);
  expect(storage.values.size).toBe(0);
});

test("packed cache fills expire individually, including stale markers, renewals and strict writes", async () => {
  const {run, storage, meter} = await start();
  const a = neighbours[0]!, b = neighbours[1]!, c = neighbours[2]!, d = neighbours[3]!;
  for (const key of [a, b, c]) {
    expect(await run(1, "GETORSET", key, kib(key), "PX", "20")).toEqual(array([integer(1), bulk(kib(key))]));
  }
  await run(2, "SET", d, kib(d));
  expect(meter.kvWrites).toBe(7);
  expect(storage.values.size).toBe(4);
  expect(await run(3, "SET", b, kib("renewed"), "PX", "2000", "GET", "STRICT")).toEqual(bulk(kib(b)));
  expect(storage.transactions).toBe(1);
  expect(await run(21, "GET", a)).toEqual({kind: "null"});
  expect(await run(21, "GETORSET", c, kib("refilled"))).toEqual(array([integer(1), bulk(kib("refilled"))]));
  const cold = await start(storage);
  expect(await cold.fire(1000)).toBe(2);
  expect(await cold.run(1001, "GET", c)).toEqual(bulk(kib("refilled")));
  expect(await cold.run(1001, "GET", b)).toEqual(bulk(kib("renewed")));
  expect(await cold.run(1001, "GET", a)).toEqual({kind: "null"});
  expect(await cold.fire(3000)).toBe(1);
  expect(storage.alarm).toBeNull();
  expect(storage.values.size).toBe(1);
  expect(await cold.run(3001, "DBSIZE")).toEqual(integer(2));
  expect(await cold.run(3001, "DEL", c, d)).toEqual(integer(2));
  expect(storage.values.size).toBe(0);
});

test("a separate expiry on one packed value leaves its neighbours alone", async () => {
  const {run, storage, meter} = await start();
  const keys = neighbours.slice(0, 4);
  const expiring = keys[1]!;
  for (const key of keys) await run(1, "SET", key, kib(key));
  expect(await run(2, "PEXPIRE", expiring, "500")).toEqual(integer(1));
  expect(meter.kvWrites).toBe(6);
  expect(storage.values.size).toBe(2);
  const cold = await start(storage);
  for (const key of keys) {
    expect(await cold.run(502, "GET", key)).toEqual(key === expiring ? {kind: "null"} : bulk(kib(key)));
  }
  expect(await cold.fire(1000)).toBe(1);
  expect(await cold.run(1001, "DBSIZE")).toEqual(integer(3));
  expect(storage.values.size).toBe(1);
});

test("mixed SCAN resumes inside a group after deleting its previous member, even across a restart", async () => {
  const {run, store, storage} = await start();
  const keys = Array.from({length: 96}, (_, i) => "scan:" + i);
  for (const key of keys) await run(1, "SET", key, kib(key));
  await run(1, "SET", "plain", "small");
  await run(1, "SET", "sql", "value", "STRICT");
  const seen: string[] = [];
  let cursor = 0;
  let db = store;
  do {
    const page = db.scan(cursor, 1)!;
    cursor = page.cursor;
    seen.push(...page.keys.map(decodeUtf8));
    if (seen.length === 3) {
      expect(await run(2, "DEL", seen[2]!)).toEqual(integer(1));
      db = (await start(storage)).store;
    }
    expect(seen.length).toBeLessThanOrEqual(98);
  } while (cursor);
  expect(seen.sort()).toEqual([...keys, "plain", "sql"].sort());
  db.flush();
  expect(storage.values.size).toBe(0);
  expect(db.dbsize()).toBe(0);
});

test("legacy individual entries, binary keys and full hash collisions stay distinct", async () => {
  const storage = new Storage();
  const old = "cf-doredis:limit:v1:k:" + btoa("legacy");
  storage.values.set(old, {value: encodeUtf8(kib("old")), reset: null});
  const {run, executor, expiry, meter} = await start(storage);
  const a = "user:162383", b = "user:379598";
  expect(keyHash(encodeUtf8(a))).toBe(keyHash(encodeUtf8(b)));
  for (const key of [a, b, "legacy", "l".repeat(65)]) await run(1, "SET", key, kib(key));
  expect(storage.values.has(old)).toBe(true);
  expect(storage.values.size).toBe(3);
  const raw = Uint8Array.of(0, 255, 195, 40);
  const bytes = Uint8Array.from({length: 1024}, (_, i) => i % 256);
  executor.request([[encodeUtf8("SET"), raw, bytes]], 2, false);
  await expiry.flush();
  expect(meter.kvWrites).toBe(5);
  const cold = await start(storage);
  expect(cold.executor.request([[encodeUtf8("GET"), raw]], 3, false)).toEqual(array([bulk(bytes)]));
  for (const key of [a, b, "legacy", "l".repeat(65)]) expect(await cold.run(3, "GET", key)).toEqual(bulk(kib(key)));
  expect(await cold.run(4, "SET", a, "1")).toEqual({kind:"simple", value:"OK"});
  expect(await cold.run(5, "INCR", a)).toEqual(integer(2));
  expect(await cold.run(6, "APPEND", a, "!")).toEqual(integer(2));
  expect(await cold.run(7, "GET", a)).toEqual(bulk("2!"));
  expect(await cold.run(7, "GET", b)).toEqual(bulk(kib(b)));
});

test("packed mutations roll back together with SQL and a failed put cannot poison the next edit", async () => {
  const {storage, run, store, executor} = await start();
  for (const key of neighbours) await run(1, "SET", key, kib(key));
  const a = neighbours[0]!, b = neighbours[1]!;
  expect(() => storage.atomic(() => {
    store.drop(encodeUtf8(a));
    store.putString(encodeUtf8(b), encodeUtf8("sql"), null, "string");
    store.flush();
    throw new Error("cancel");
  })).toThrow("cancel");
  store.rollback();
  expect(await run(2, "DBSIZE")).toEqual(integer(9));
  storage.reject = true;
  await expect(run(3, "SET", a, kib("rejected"))).rejects.toThrow("storage backpressure");
  storage.reject = false;
  await run(4, "SET", b, kib("after"));
  const multi = [["GET", a], ["GET", b], ["DEL", a], ["SET", b, "sql"], ["GET", b]];
  expect(executor.request(multi.map(args => args.map(encodeUtf8)), 5, true)).toEqual(
    array([bulk(kib(a)), bulk(kib("after")), integer(1), {kind:"simple", value:"OK"}, bulk("sql")]));
  expect(await run(6, "DBSIZE")).toEqual(integer(8));
});
