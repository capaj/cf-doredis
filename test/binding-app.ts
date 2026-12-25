import { Redis, RedisDO as EmbeddedRedisDO } from "cf-doredis";

export class RedisDO extends EmbeddedRedisDO {
  async stored() {
    const { kv, sql } = this.ctx.storage;
    const alarm = await this.ctx.storage.getAlarm();
    return { alarm, kv: Array.from(kv.list()).length, rows: sql.exec("SELECT count(*) AS n FROM meta").one().n };
  }
}

export default {
  async fetch(request, env) {
    if (new URL(request.url).pathname === "/expiry") {
      const stub = env.DATABASE.getByName("expiry");
      using db = Redis.fromBinding(stub);
      if (request.method === "POST") {
        await Promise.all([
          db.set("small", "x", {px: 200}), db.set("packed", new Uint8Array(1024), {px: 200}),
          db.setex("later", 1, "x"), db.rateLimit("ip", {limit: 5, windowMs: 200}),
          db.set("kept", "x", {px: 200}), db.incr("count"), db.set("session", "x", {ex: 60}),
          db.multi().hset("hash", {a: 1}).pexpire("hash", 200).exec(),
        ]);
        const edits = [await db.persist("kept"), await db.pexpire("count", 200), await db.pexpire("ip", 300),
          await db.getex("session", {px: 200}), await db.pexpire("packed", 300, {xx: true, strict: true}),
          await db.pexpire("missing", 200)];
        if (edits.join() !== "1,1,1,x,1,0") throw new Error("Unexpected expiry replies " + edits);
      }
      const deadline = Date.now() + 10_000;
      let stored = await stub.stored();
      while (stored.alarm !== null && Date.now() < deadline) {
        await scheduler.wait(50);
        stored = await stub.stored();
      }
      return Response.json({...stored, kept: await db.get("kept")});
    }
    if (new URL(request.url).pathname === "/packed") {
      using db = Redis.fromBinding(env.DATABASE.getByName("packed"));
      const count = 128;
      const value = (i: number) => new Uint8Array(1024).fill(i);
      if (request.method === "POST") {
        const p = db.pipeline();
        for (let i = 0; i < count; i++) p.set("k:" + i, value(255));
        await p.exec();
        for (let i = 0; i < count; i += 32) {
          await Promise.all(Array.from({length: 32}, async (_, n) => {
            using client = Redis.fromBinding(env.DATABASE.getByName("packed"));
            await client.set("k:" + (i + n), value(i + n));
          }));
        }
      }
      const p = db.pipeline();
      for (let i = 0; i < count; i++) p.getBuffer("k:" + i);
      const values = await p.exec<Uint8Array[]>();
      if (values.some((v, i) => v?.length !== 1024 || v.some(b => b !== i))) throw new Error("Packing mismatch");
      let cursor = "0";
      const seen = new Set<string>();
      do {
        const [next, keys] = await db.scan(cursor, {count: 3});
        for (const key of keys) {
          if (seen.has(key)) throw new Error("Duplicate packed key");
          seen.add(key);
        }
        cursor = next;
      } while (Number(cursor));
      return Response.json({values: values.length, scanned: seen.size, dbsize: await db.dbsize()});
    }
    if (new URL(request.url).pathname === "/cache") {
      using cache = Redis.fromBinding(env.DATABASE.getByName("permanent-cache"));
      let calls = 0;
      const value = await cache.getOrSet("no-expiry", () => {
        calls++;
        return "kept";
      });
      const confirmed = await cache.getOrSet("no-expiry", "ignored", {strict: true});
      return Response.json({value, confirmed, calls, ttl: await cache.pttl("no-expiry")});
    }
    using db = Redis.fromBinding(env.DATABASE.getByName("embedded-checks"));
    const bytes = new Uint8Array(8_000_000).fill(255);
    await db.set("large", bytes);
    if (await db.expire("large", 120) !== 1) throw new Error("Large value was not updated");
    const result = await db.getBuffer("large");
    if (result?.length !== bytes.length || result.some(x => x !== 255)) throw new Error("Binary mismatch");
    const writes = await db.multi().hset("h", {key: 1}).rpush("l", "b", "a")
      .sadd("s", "a", "a").zadd("z", {score: -0.75, member: "a"}).exec();
    const reads = await Promise.all([
      db.hgetall("h"), db.lrange("l", 0, -1), db.smembers("s"), db.zscore("z", "a"),
      db.incrby("integer", 9223372036854775807n),
    ]);
    const batch = db.pipeline();
    for (let i = 0; i < 1024; i++) batch.get("missing");
    const replies = await batch.exec();
    if (replies.length !== 1024 || replies.some(x => x !== null)) throw new Error("RPC batch mismatch");
    return Response.json({writes, reads, stats: db.stats});
  },
} satisfies ExportedHandler<{DATABASE: DurableObjectNamespace<RedisDO>}>;
