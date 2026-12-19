import { direct, rest } from "./clients";
import { Redis as Socket } from "../../bridge/client";
import { fixtures, operations, routes, type Operation, type Route, type Sample, type Times } from "./cases";

type Env = {
  BENCH_TOKEN: string;
  DOREDIS_URL: string;
  DOREDIS_AUTH_TOKEN: string;
  UPSTASH_URL: string;
  UPSTASH_TOKEN: string;
  DATABASE: DurableObjectNamespace;
  PREFIX: string;
  TARGET: string;
};

const empty = (): Times => ({ first: null, get: null, get4k: null, pipeline: null, pipeline4k: null, setEx: null });

async function measure(env: Env, ingress: string, index: number, pair?: Operation): Promise<Sample> {
  const ms = { upstash: empty(), radish: empty(), socket: empty(), binding: empty() };
  const clients = {
    upstash: rest(env.UPSTASH_URL, env.UPSTASH_TOKEN),
    radish: rest(env.DOREDIS_URL, env.DOREDIS_AUTH_TOKEN),
    socket: new Socket({ url: env.DOREDIS_URL, token: env.DOREDIS_AUTH_TOKEN, enableAutoPipelining: false,
      automaticDeserialization: false, timeoutMs: 5000 }),
    binding: direct(env.DATABASE, new URL(env.DOREDIS_URL).pathname.split("/db/")[1]),
  };
  const small = fixtures(env.PREFIX, 256);
  const large = fixtures(env.PREFIX, 4096);
  async function time(route: Route, op: Operation) {
    const client = clients[route];
    const rows = op.endsWith("4k") ? large : small;
    const row = rows[index % rows.length]!;
    const start = performance.now();
    try {
      if (op === "setEx") {
        if (await client.set(env.PREFIX + ":write", row.value, { ex: 1800 }) !== "OK") return;
      } else if (op.startsWith("pipeline")) {
        const batch: { get(key: string): unknown; exec(): Promise<unknown[]> } = client.pipeline();
        for (const { key } of rows) batch.get(key);
        const got = await batch.exec();
        if (got.length !== rows.length || got.some((v, i) => v !== rows[i]!.value)) return;
      } else if (await client.get(row.key) !== row.value) return;
      ms[route][op] = performance.now() - start;
    } catch {
      ms[route][op] = null;
    }
  }
  try {
    const activeRoutes = pair ? routes.slice(0, 2) : routes;
    for (const [step, op] of (pair ? [pair] : operations).entries()) {
      for (let i = 0; i < activeRoutes.length; i++) {
        const direction = index % 8 < 4 ? 1 : -1;
        const route = activeRoutes[(index + step + direction * i + activeRoutes.length) % activeRoutes.length]!;
        await time(route, op);
      }
    }
    return { index, ingress, ms };
  } finally {
    clients.socket.close();
  }
}

export default {
  async fetch(request, env) {
    if (!env.BENCH_TOKEN || request.headers.get("authorization") !== "Bearer " + env.BENCH_TOKEN ||
        request.method !== "POST") return new Response(null, { status: 403 });
    const url = new URL(request.url);
    const regional = url.pathname.startsWith("/regional/");
    const path = regional ? url.pathname.slice("/regional".length) : url.pathname;
    if (regional) env = { ...env, DOREDIS_URL: env.DOREDIS_URL + "/db/local-" + env.TARGET };
    const ingress = String(request.cf?.colo ?? "unknown");
    const keys = [...fixtures(env.PREFIX, 256), ...fixtures(env.PREFIX, 4096)];
    const upstash = rest(env.UPSTASH_URL, env.UPSTASH_TOKEN);
    if (path === "/seed") {
      const clients = regional ? [rest(env.DOREDIS_URL, env.DOREDIS_AUTH_TOKEN)] : [direct(env.DATABASE), upstash];
      for (const client of clients) {
        for (const { key, value } of keys) {
          if (await client.set(key, value, { ex: 1800 }) !== "OK") return new Response(null, { status: 502 });
        }
      }
      return Response.json({ ingress });
    }
    if (path === "/clean") {
      const names = [...keys.map(f => f.key), env.PREFIX + ":write"];
      const radish = rest(env.DOREDIS_URL, env.DOREDIS_AUTH_TOKEN);
      return Response.json({ radish: await radish.del(...names), upstash: regional ? 0 : await upstash.del(...names) });
    }
    const match = /^\/(?:(first|pipeline4k)\/)?(\d{1,3})$/.exec(path);
    if (!match) return new Response(null, { status: 404 });
    const pair = match[1] as Operation | undefined;
    const sample = await measure(env, ingress, Number(match[2]), pair);
    if (pair) {
      return Response.json({ index: sample.index, ingress, op: pair,
        upstash: sample.ms.upstash[pair], radish: sample.ms.radish[pair] });
    }
    return Response.json(sample, {
      headers: { "cache-control": "no-store" },
    });
  },
} satisfies ExportedHandler<Env>;
