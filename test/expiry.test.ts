import { TieredStore } from "../src/tier/store";
import { expect, test } from "bun:test";
import { Expiry, GC_BATCH } from "../src/expiry";
import { Executor } from "../src/executor";
import { Store } from "../src/store";
import { array, bulk, decodeUtf8, encodeUtf8, integer, type Reply } from "../src/types";
import { FakeSqlStorage } from "./sqlite-adapter";

class Alarms {
  at: number | null = null;
  writes = 0;
  fail = false;

  async getAlarm() { return this.at }
  async setAlarm(time: number) {
    if (this.fail) throw new Error("alarm failure");
    this.writes++;
    this.at = time;
  }
  async deleteAlarm() { this.at = null }
}

async function start(sql = new FakeSqlStorage(), alarms = new Alarms()) {
  const store = new Store(sql);
  const expiry = new Expiry(store, alarms);
  const executor = new Executor({
    store, sql, atomically:run=>sql.db.transaction(run)(),
  });
  await expiry.load();
  async function run(at: number, ...args: string[]) {
    const reply = executor.request([args.map(encodeUtf8)], at, false);
    await expiry.flush();
    if (reply.kind !== "array") throw new Error("Missing reply");
    return reply.value[0]!;
  }
  async function fire(at: number) {
    alarms.at = null;
    const count = store.sweep(at, GC_BATCH, run => sql.db.transaction(run)());
    await expiry.fired();
    return count;
  }
  return {store, sql, alarms, expiry, run, fire};
}

test("weighted limits persist across restarts, share one deadline and deny without mutations", async () => {
  const {run, sql, alarms} = await start();
  const changes = () => sql.db.query("SELECT total_changes()").values()[0]![0];
  const result = (...values: number[]) => array(values.map(integer));
  expect(await run(4, "RATELIMIT", "ip", "5", "100", "3")).toEqual(result(1, 5, 2, 104));
  const fresh = await start(sql, alarms);
  const before = changes();
  expect(await fresh.run(20, "RATELIMIT", "ip", "5", "9999", "3")).toEqual(result(0, 5, 2, 104));
  expect(await fresh.run(21, "GET", "ip")).toEqual(bulk("3"));
  expect(await fresh.run(21, "PTTL", "ip")).toEqual(integer(83));
  expect(changes()).toBe(before);
  expect(await fresh.run(102, "RATELIMIT", "ip", "5", "100", "2")).toEqual(result(1, 5, 0, 104));
  expect(await fresh.run(103, "RATELIMIT", "ip", "5", "100")).toEqual(result(0, 5, 0, 104));
  expect(await fresh.run(104, "RATELIMIT", "ip", "5", "200")).toEqual(result(1, 5, 4, 304));
  expect(alarms.writes).toBe(1);
  expect(await fresh.fire(1000)).toBe(1);
  expect(alarms.at).toBeNull();
});

test("native commands validate wire arguments before mutating counters or cached data", async () => {
  const {run, alarms} = await start();
  for (const args of [
    ["0", "100"], ["01", "100"], ["1", "-1"], ["2", "100", "3"], ["2", "1", "1", "x"],
    ["9007199254740992", "1"], ["1", "8640000000000000"], ["1", "1", "1.5"],
  ]) expect((await run(10, "RATELIMIT", "k", ...args)).kind).toBe("error");
  for (const args of [["EX", "0"], ["PXAT", "20"], ["EX", "1", "NX"], ["GET"], ["EX", "PX"]]) {
    expect((await run(10, "GETORSET", "k", "x", ...args)).kind).toBe("error");
  }
  expect((await run(10, "GET", "k")).kind).toBe("null");
  expect(alarms.writes).toBe(0);
  await run(10, "SET", "k", "1");
  expect((await run(10, "RATELIMIT", "k", "2", "10")).kind).toBe("error");
  for (const text of ["-1", "abc", "9007199254740992"]) {
    await run(10, "SET", "k", text, "PX", "20");
    expect((await run(10, "RATELIMIT", "k", "2", "10")).kind).toBe("error");
    expect(await run(10, "GET", "k")).toEqual(bulk(text));
  }
  await run(10, "HSET", "hash", "a", "1");
  for (const args of [["RATELIMIT","hash","1","1"], ["GETORSET","hash","v"], ["CACHE.FILL","hash","CLAIM","10"]]) {
    const reply = await run(10, ...args);
    expect(reply.kind === "error" && reply.value.startsWith("WRONGTYPE")).toBe(true);
  }
});

test("cache hit preserves the original deadline, including empty payloads and unswept expiration", async () => {
  const {run, alarms} = await start();
  expect(await run(10, "GETORSET", "k", "", "PX", "5")).toEqual(array([integer(1), bulk("")]));
  expect(await run(11, "GETORSET", "k", "other", "EX", "100")).toEqual(array([integer(0), bulk("")]));
  expect(await run(12, "PTTL", "k")).toEqual(integer(3));
  expect(await run(15, "GETORSET", "k", "fresh")).toEqual(array([integer(1), bulk("fresh")]));
  expect(await run(16, "PTTL", "k")).toEqual(integer(-1));
  expect(alarms.writes).toBe(1);
});

function token(reply: Reply): string {
  if (reply.kind !== "array" || reply.value[1]?.kind !== "bulk") throw Error("Expected a lease token");
  expect(reply.value[0]).toEqual(integer(1));
  return decodeUtf8(reply.value[1].value);
}

test("leases are transient, expire exactly and cannot resurrect deleted keys", async () => {
  const {run, sql, alarms} = await start();
  const claim = (at: number) => run(at, "CACHE.FILL", "k", "CLAIM", "100");
  const first = token(await claim(1));
  expect(await claim(100)).toEqual(array([integer(2), integer(1)]));
  const second = token(await claim(101));
  expect(await run(102, "CACHE.FILL", "k", "RELEASE", first)).toEqual(integer(0));
  expect((await run(102, "CACHE.FILL", "k", "COMMIT", first, "stale")).kind).toBe("error");
  expect(await claim(102)).toEqual(array([integer(2), integer(99)]));
  const fresh = await start(sql, alarms);
  expect((await fresh.run(103, "CACHE.FILL", "k", "COMMIT", second, "old")).kind).toBe("error");
  for (const args of [["DEL", "k"], ["UNLINK", "k"], ["FLUSHDB"], ["FLUSHALL"]]) {
    const lease = token(await fresh.run(104, "CACHE.FILL", "k", "CLAIM", "50"));
    await fresh.run(105, ...args);
    expect((await fresh.run(106, "CACHE.FILL", "k", "COMMIT", lease, "late")).kind).toBe("error");
  }
  expect(alarms.writes).toBe(0);
  expect((await fresh.run(107, "GET", "k")).kind).toBe("null");
});

test("fresh schema omits tiering, normal GET hides a stale row without mutating it", async () => {
  const {run, sql, alarms, store} = await start();
  expect(sql.exec("SELECT name FROM sqlite_master WHERE type = 'trigger' OR name IN ('str','meta_evictable')").toArray()).toHaveLength(0);
  expect((await run(10,"SET","k","v","PX","1")).kind).toBe("simple");
  expect(alarms.at).toBe(1000);
  const changes = () => sql.db.query("SELECT total_changes()").values()[0]![0];
  const before = changes();
  expect((await run(10,"GET","k")).kind).toBe("bulk");
  expect((await run(11,"GET","k")).kind).toBe("null");
  expect((await run(11,"MGET","k","missing")).kind).toBe("array");
  expect(changes()).toBe(before);
  expect(alarms.writes).toBe(1);
  expect(store.nextExpiry()).toBe(11);
  await run(12,"SADD","k","member");
  expect((await run(13,"SCARD","k"))).toEqual({kind:"integer",value:1n});
  expect(store.nextExpiry()).toBeNull();
});

test("recreation keeps a persisted alarm, brings it forward once, tolerates a stale wake and then goes idle", async () => {
  const first = await start();
  const {sql, alarms} = first;
  await first.run(1,"SET","a","1","PXAT","5200");
  const second = await start(sql,alarms);
  await second.run(2,"GET","a");
  await second.run(2,"SET","b","2","PXAT","6001");
  expect(alarms.writes).toBe(1);
  await second.run(2,"PEXPIREAT","a","2100");
  expect(alarms.at).toBe(3000);
  await second.run(2,"PEXPIREAT","a","2200");
  await second.run(2,"PERSIST","a");
  await second.run(2,"RENAME","b","c");
  await second.run(2,"COPY","c","d");
  expect(alarms.writes).toBe(2);
  alarms.at = null;
  const third = await start(sql, alarms);
  expect(alarms.writes).toBe(2);
  expect(await third.fire(3000)).toBe(0);
  expect(await alarms.getAlarm()).toBe(7000);
  expect(await third.fire(7000)).toBe(2);
  expect(alarms.at).toBeNull();
  expect((await third.run(8000,"GET","a")).kind).toBe("bulk");
  expect(alarms.writes).toBe(3);
});

test("missing or failed schedules recover from SQLite on the next event", async () => {
  const {run, sql, alarms} = await start();
  alarms.fail = true;
  await expect(run(1,"SET","k","val","PXAT","2001")).rejects.toThrow("alarm failure");
  alarms.fail = false;
  await run(2,"GET","k");
  expect(alarms.at).toBe(3000);
  for (const stale of [null, 5000]) {
    alarms.at = stale;
    const fresh = await start(sql, alarms);
    expect(alarms.at).toBe(stale);
    await fresh.run(2001,"GET","k");
    expect(alarms.at).toBe(3000);
  }
  expect(alarms.writes).toBe(3);
});

test("a single deadline drains in bounded batches across restarts without polling", async () => {
  const first = await start();
  for (let i=0;i<257;i++) await first.run(1,"SET",String(i),"ok","PXAT","2000");
  expect(first.alarms.writes).toBe(1);
  for (const n of [128,128,1]) {
    first.alarms.at = null;
    const current = await start(first.sql,first.alarms);
    expect(await current.fire(2100)).toBe(n);
    expect(await first.alarms.getAlarm()).toBe(n === 1 ? null : 2000);
  }
  expect(first.alarms.writes).toBe(3);
  expect(first.store.dbsize()).toBe(0);
});

test("refuse a legacy split schema without modifying the existing values", () => {
  const sql = new FakeSqlStorage();
  new TieredStore(sql);
  sql.exec("INSERT INTO str VALUES (x'00', x'ff')");
  expect(()=>new Store(sql)).toThrow("Legacy split tables");
  expect(sql.exec("SELECT hex(val) AS v FROM str").one().v).toBe("FF");
});
