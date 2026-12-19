import { Redis, RedisDO } from "cf-doredis";
export { RedisDO };

type Env = { DATABASE: DurableObjectNamespace<RedisDO> };

export default {
  async fetch(request, env) {
    if (new URL(request.url).pathname !== "/") return new Response(null, {status: 404});
    using db = Redis.fromBinding(env.DATABASE.getByName("demo"));
    const quota = await db.rateLimit("demo:quota", {limit: 60, windowMs: 60_000});
    if (!quota.success) return new Response("Too many requests", {status: 429});
    const [visits, cached] = await Promise.all([
      db.incr("visits"),
      db.getOrSet("greeting", () => "Hello from cf-doredis", {ex: 300}),
    ]);
    return Response.json({visits, cached});
  },
} satisfies ExportedHandler<Env>;
