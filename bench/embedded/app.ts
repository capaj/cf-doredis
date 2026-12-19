import { Redis } from "../../bridge/client";
import type { BenchmarkDB } from "./owner";

export type AppEnv = {
  DATABASE: DurableObjectNamespace<BenchmarkDB> & DurableObjectNamespace;
  BENCH_TOKEN: string;
  DOREDIS_AUTH_TOKEN: string;
  OWNER: string;
};

export const paths = ["publicGet", "bindingGet", "rpcGet", "threeCalls", "oneCall"] as const;
export type Path = typeof paths[number];
export type Sample = { colo: string; ms: Record<Path, number | null> };

const fixtures = Array.from({ length: 8 }, (_, i) => ({
  session: "session:" + i,
  user: "user:" + (i * 13 + 19),
  profile: "profile:" + (i * 17 + 3),
  value: ("user-" + i).padEnd(256, "x"),
}));

async function command(env: AppEnv, args: string[], external = false) {
  const request = new Request(env.OWNER, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(external ? { authorization: "Bearer " + env.DOREDIS_AUTH_TOKEN } : {}),
    },
    body: JSON.stringify(args),
    redirect: "manual",
  });
  const reply = external ? await fetch(request) : await env.DATABASE.getByName("default").fetch(request);
  if (!reply.ok) throw new Error("Command failed");
  return (await reply.json() as { result: unknown }).result;
}

async function sample(env: AppEnv, index: number, colo: string): Promise<Sample> {
  const row = fixtures[index % fixtures.length]!;
  const calls = {
    publicGet: () => command(env, ["GET", row.profile], true),
    bindingGet: () => command(env, ["GET", row.profile]),
    rpcGet: () => env.DATABASE.getByName("default").lookup(row.profile, 1),
    threeCalls: async () => {
      const db = env.DATABASE.getByName("default");
      const user = await db.lookup(row.session, 1);
      const profile = await db.lookup(user, 1);
      return db.lookup(profile, 1);
    },
    oneCall: () => env.DATABASE.getByName("default").lookup(row.session, 3),
  };
  const ms = {} as Sample["ms"];
  const direction = index % 2 === 0 ? 1 : -1;
  for (let offset = 0; offset < paths.length; offset++) {
    const path = paths[(index + direction * offset + paths.length) % paths.length]!;
    const start = performance.now();
    try {
      const value = await calls[path]();
      ms[path] = value === row.value ? performance.now() - start : null;
    } catch {
      ms[path] = null;
    }
  }
  return { colo, ms };
}

export default {
  async fetch(request: Request, env: AppEnv) {
    if (!env.BENCH_TOKEN || request.headers.get("authorization") !== "Bearer " + env.BENCH_TOKEN ||
        request.method !== "POST") return new Response(null, { status: 403 });
    const path = new URL(request.url).pathname;
    const colo = String(request.cf?.colo ?? "unknown");
    if (path === "/ready") return Response.json({ colo });
    if (path === "/sdk") {
      const client = new Redis({ url: env.OWNER, token: env.DOREDIS_AUTH_TOKEN, transport: "rest" });
      try {
        const row = fixtures[0]!;
        const value = await client.get(row.profile);
        const [user, profile] = await client.pipeline().get(row.session).get(row.user).exec();
        const ok = value === row.value && user === row.user && profile === row.profile;
        return Response.json({ ok, colo }, { status: ok ? 200 : 502 });
      } finally {
        client.close();
      }
    }
    if (path === "/seed") {
      const entries = fixtures.flatMap(r => [r.session, r.user, r.user, r.profile, r.profile, r.value]);
      return Response.json(await command(env, ["MSET", ...entries]));
    }
    if (path === "/clean") {
      const keys = fixtures.flatMap(r => [r.session, r.user, r.profile]);
      return Response.json(await command(env, ["DEL", ...keys]));
    }
    if (!/^\/\d{1,3}$/.test(path)) return new Response(null, { status: 404 });
    return Response.json(await sample(env, Number(path.slice(1)), colo));
  },
} satisfies ExportedHandler<AppEnv>;
