import router, { RedisDO } from "../bridge/worker";
import { Redis } from "../sdk";
export { RedisDO };

type Env = {
  DATABASE: DurableObjectNamespace<RedisDO> & DurableObjectNamespace;
  DOREDIS_AUTH_TOKEN: string;
};

export default {
  async fetch(req, env) {
    const { pathname, searchParams } = new URL(req.url);
    if (!pathname.startsWith("/rpc/")) return router.fetch(req, env);
    if (!env.DOREDIS_AUTH_TOKEN || req.method !== "POST" ||
        req.headers.get("authorization") !== "Bearer " + env.DOREDIS_AUTH_TOKEN) {
      return new Response(null, {status: 403});
    }
    const name = searchParams.get("db")!;
    if (!/^native-[a-f0-9-]{36}$/.test(name)) return new Response(null, {status: 400});
    const stub = () => env.DATABASE.getByName(name);
    const db = stub();
    const cache = {ex: 240};
    switch (pathname.slice(5)) {
      case "writes":
      case "writes-strict": {
        using redis = Redis.fromBinding(db);
        const key = pathname.slice(5), strict = key === "writes-strict";
        return Response.json(await Promise.all([redis.set(key, 41, {strict}), redis.incr(key, {strict}), redis.get(key)]));
      }
      case "writes-mixed": {
        using redis = Redis.fromBinding(db);
        return Response.json(await redis.pipeline().incr("writes", {strict: true})
          .set("writes", 50, {strict: true, get: true}).incr("writes").get("writes").exec());
      }
      case "rewrite": {
        using redis = Redis.fromBinding(db);
        return Response.json(await redis.pipeline().set("refresh", 1, {ex: 300})
          .set("refresh", 2, {get: true, ex: 600}).get("refresh").exec());
      }
      case "expiry": {
        using redis = Redis.fromBinding(db);
        const at = Math.floor(Date.now() / 1000) + 600;
        return Response.json(await redis.pipeline().set("lease", 1).expireat("lease", at).incr("lease")
          .expireat("lease", at).expire("lease", 60, "NX").getex("lease", {persist: true}).expire("absent", 60).exec());
      }
      case "expiry-strict": {
        using redis = Redis.fromBinding(db);
        return Response.json([await redis.expire("lease", 600, {strict: true}), await redis.incr("lease")]);
      }
      case "session": {
        using redis = Redis.fromBinding(db);
        const [ok, id, quota] = await Promise.all([
          redis.set("id", "user"), redis.get("id"), redis.rateLimit("quota", {limit: 5, windowMs: 180_000}),
        ]);
        if (!id) throw new Error("Missing session key");
        const user = await redis.getOrSet(id, () => ({name: "Ada"}), cache);
        const hits = await redis.pipeline().get(id).get("quota").exec();
        const counts = await redis.multi().incr("calls").incr("calls").exec();
        return Response.json({ok, id, quota, user, hits, counts, stats: redis.stats});
      }
      case "session-reads": {
        using redis = Redis.fromBinding(db);
        const id = await redis.get("id");
        if (!id) throw new Error("Missing session key");
        const user = await redis.getOrSet(id, () => { throw new Error("Unexpected miss") });
        const n = await redis.get<number>("calls");
        return Response.json({user, n, stats: redis.stats});
      }
      case "session-parallel": {
        using redis = Redis.fromBinding(db, {enableAutoPipelining: false});
        const replies = await Promise.all(Array.from({length: 16}, () => redis.incr("parallel")));
        return Response.json({replies, stats: redis.stats});
      }
      case "session-native": {
        using session = await db.openSession();
        const quota = await session.rateLimit("quota", {limit: 5, windowMs: 180_000});
        const page = await session.getOrSet("session-native", async () => ({remaining: quota.remaining}), cache);
        return Response.json(page);
      }
      case "limit": return Response.json(await db.rateLimit("ip", {limit: 2, windowMs: 120_000}));
      case "strict": return Response.json(await db.rateLimit("strict", {limit: 2, windowMs: 150_000, strict: true}));
      case "burst": {
        const results = await Promise.all(Array.from({length: 24}, () =>
          stub().rateLimit("burst", {limit: 7, windowMs: 120_000})));
        return Response.json(results);
      }
      case "value": return Response.json(await db.getOrSet("value", {v: 1}, cache));
      case "strict-value": return Response.json(await db.getOrSet("strict-value", {v: 2}, {...cache, strict: true}));
      case "strict-loader": return Response.json(await db.getOrSet("strict-loader", () => "loaded", {...cache, strict: true}));
      case "persistent": return Response.json(await db.getOrSet("persistent", () => "keep"));
      case "compete": {
        const winner = await db.getOrSet("race", async () => {
          await stub().getOrSet("race", "newer", cache);
          return "stale";
        }, cache);
        return Response.json(winner);
      }
      case "shared": {
        let ran = false;
        const value = await db.getOrSet("shared", async () => {
          ran = true;
          await scheduler.wait(75);
          return crypto.randomUUID();
        }, cache);
        return Response.json({ran, value});
      }
      case "load": {
        let calls = 0;
        const values = await Promise.all(Array.from({length: 16}, (_, i) =>
          stub().getOrSet("page", async () => {
            calls++;
            await scheduler.wait(40);
            return {i};
          }, cache)));
        return Response.json({calls, values});
      }
      case "recover": {
        try {
          await db.getOrSet("retry", async () => { throw new Error("test origin failure") }, cache);
          throw new Error("Loader should have failed");
        } catch (e) {
          if (!(e instanceof Error && e.message.includes("test origin failure"))) throw e;
        }
        return Response.json(await stub().getOrSet("retry", () => "ok", {...cache, waitTimeoutMs: 0}));
      }
      case "large-cache":
      case "large": {
        using redis = Redis.fromBinding(db);
        const value = new Uint8Array(8_000_000).fill(0xff);
        value[0] = 0;
        const key = pathname.slice(5);
        if (key === "large") await redis.set(key, value);
        else await redis.getOrSet(key, value, {binary: true});
        const stored = await redis.getBuffer(key);
        if (!stored || stored.length !== value.length || !stored.every((v, i) => v === value[i])) {
          throw new Error("Invalid 8 MB round trip");
        }
        return Response.json(stored.length);
      }
      case "binary": {
        const bytes = new Uint8Array([0, 255, 254, 128]);
        const found = await db.getOrSet(bytes, () => bytes, {...cache, binary: true});
        if (!(found instanceof Uint8Array)) throw new Error("Expected bytes");
        return Response.json([...found]);
      }
      default: return new Response(null, {status: 404});
    }
  },
} satisfies ExportedHandler<Env>;
