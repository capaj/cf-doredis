import { expect, test } from "bun:test";
import { Expiry, GC_BATCH } from "../src/expiry";
import { SessionExecutor } from "../src/session";
import { Store } from "../src/store";
import { encodeUtf8 } from "../src/types";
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
}

async function start(sql = new FakeSqlStorage(), alarms = new Alarms()) {
  const store = new Store(sql);
  const expiry = new Expiry(store, alarms);
  const executor = new SessionExecutor({
    store, sql, bucket:null, peers:()=>[], atomically:run=>sql.db.transaction(run)(),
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
    const count = store.sweep(at, GC_BATCH);
    await expiry.fired();
    return count;
  }
  return {store, sql, alarms, expiry, run, fire};
}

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
  new Store(sql,Date.now,true);
  sql.exec("INSERT INTO str VALUES (x'00', x'ff')");
  expect(()=>new Store(sql)).toThrow("Legacy split tables");
  expect(sql.exec("SELECT hex(val) AS v FROM str").one().v).toBe("FF");
});
