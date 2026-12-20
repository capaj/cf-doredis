import { Redis, RedisDO } from "cf-doredis";
export { RedisDO };

export default {
  async fetch(request, env) {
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
    await db.set("large", bytes, {ex: 120});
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
