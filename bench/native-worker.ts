import router, { RedisDO } from "../src/worker";
export { RedisDO };

type Env = {
  DATABASE: DurableObjectNamespace<RedisDO> & DurableObjectNamespace;
  RADISH_AUTH_TOKEN: string;
};

export default {
  async fetch(req, env) {
    const { pathname, searchParams } = new URL(req.url);
    if (!pathname.startsWith("/rpc/")) return router.fetch(req, env);
    if (!env.RADISH_AUTH_TOKEN || req.method !== "POST" ||
        req.headers.get("authorization") !== "Bearer " + env.RADISH_AUTH_TOKEN) {
      return new Response(null, {status: 403});
    }
    const name = searchParams.get("db")!;
    if (!/^native-[a-f0-9-]{36}$/.test(name)) return new Response(null, {status: 400});
    const stub = () => env.DATABASE.getByName(name);
    const db = stub();
    const cache = {ex: 240};
    switch (pathname.slice(5)) {
      case "limit": return Response.json(await db.rateLimit("ip", {limit: 2, windowMs: 120_000}));
      case "burst": {
        const results = await Promise.all(Array.from({length: 24}, () =>
          stub().rateLimit("burst", {limit: 7, windowMs: 120_000})));
        return Response.json(results);
      }
      case "value": return Response.json(await db.getOrSet("value", {v: 1}, cache));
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
