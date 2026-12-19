import { locationCodes } from "../duel/location";
import { BenchmarkDB as EmbeddedDB } from "../embedded/owner";
import { samples, type Region } from "../duel/cases";
import { fixtures } from "../worker/cases";
import { direct } from "../worker/clients";
import { d1First, plan, type Route, type Row, type Timing, type Trial } from "./cases";

export class BenchmarkDB extends EmbeddedDB {
  async locate() {
    return locationCodes();
  }
}

type Env = {
  DATABASE: DurableObjectNamespace<BenchmarkDB> & DurableObjectNamespace;
  REGION: Region;
  WEUR: boolean;
  BENCH_TOKEN: string;
  DB: D1Database;
};

const small = fixtures("d1", 256);
const medium = fixtures("d1", 1024);
const large = fixtures("d1", 4096);
const seed = [...small, ...medium, ...large];
const point = "SELECT value FROM cache WHERE key = ?";
const batch = "SELECT value FROM cache WHERE key IN (?,?,?,?,?,?,?,?) ORDER BY key";
const upsert = "INSERT INTO cache(key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value";

function route(meta: D1Meta): Route {
  if (!meta.served_by_region || typeof meta.served_by_primary !== "boolean") throw new Error("Missing D1 route");
  return {
    region: meta.served_by_region, primary: meta.served_by_primary, colo: meta.served_by_colo ?? null,
    reads: meta.rows_read, writes: meta.rows_written, attempts: meta.total_attempts ?? null,
    sqlMs: meta.timings?.sql_duration_ms ?? meta.duration,
  };
}

export default {
  async fetch(request, env) {
    if (!env.BENCH_TOKEN || request.headers.get("authorization") !== "Bearer " + env.BENCH_TOKEN ||
        request.method !== "POST") return new Response(null, { status: 403 });
    const { pathname, searchParams } = new URL(request.url);
    if (env.WEUR !== searchParams.has("weur")) return new Response(null, { status: 409 });
    const region = env.REGION;
    const ingress = String(request.cf?.colo ?? "unknown");
    if (pathname === "/ready") return Response.json({ region, ingress });
    const slot = searchParams.get("slot") ?? "";
    const us = region === "us-east-1" ? slot : searchParams.get("us") ?? "";
    if (!/^\d$/.test(slot) || !/^\d$/.test(us)) return new Response(null, { status: 400 });
    const localName = region + "-" + slot;
    const usName = "us-east-1-" + us;

    if (pathname === "/locate") {
      const locationHint = region === "us-east-1" ? "enam" : "weur";
      const stub = env.DATABASE.getByName(localName, Number(slot) % 2 ? { locationHint } : {});
      const [worker, object] = await Promise.all([locationCodes(), stub.locate()]);
      return Response.json({ region, ingress, name: localName, worker, object,
        ...(region === "eu-central-1" && { us: { name: usName, object: await env.DATABASE.getByName(usName).locate() } }),
      });
    }

    if (pathname === "/seed") {
      if (region === (env.WEUR ? "eu-central-1" : "us-east-1")) {
        await env.DB.prepare("CREATE TABLE cache(key TEXT PRIMARY KEY, value TEXT NOT NULL) WITHOUT ROWID").run();
        await env.DB.batch(seed.map(r => env.DB.prepare(upsert).bind(r.key, r.value)));
      }
      if (!env.WEUR) {
        const replies = await direct(env.DATABASE, localName).send(seed.map(r => ["SET", r.key, r.value, "NX"]));
        if (replies.length !== seed.length || replies.some(r => r !== "OK")) return new Response(null, { status: 502 });
      }
      const read = await env.DB.withSession("first-primary").prepare("SELECT count(*) AS n FROM cache").all<{ n: number }>();
      return Response.json({ region, keys: read.results[0]?.n, source: route(read.meta) });
    }

    const match = /^\/([a-z0-9]+)\/(\d{1,3})$/.exec(pathname);
    const trial = match?.[1] as Trial;
    const index = Number(match?.[2]);
    if (!plan(region).includes(trial) || !(index <= samples)) return new Response(null, { status: 404 });
    const name = trial === "shared" ? usName : localName;
    const client = direct(env.DATABASE, name);
    const i = index % small.length;
    const item = (trial === "get1k" ? medium : trial === "get4k" ? large : small)[i]!;
    const write = trial === "set";
    const key = write ? `${env.WEUR ? "weur:" : ""}write:${region}:${index}${searchParams.has("rerun") ? ":2" : ""}` : item.key;
    const second = write ? { key, value: item.value } : trial === "get" ? small[(i + 1) % small.length]! : null;
    const timing = {} as Timing;
    const next = {} as Timing;
    const row: Row = { region, ingress, name, trial, index, timing, d1First: d1First(trial, index), ...(second && { next }) };
    const expected = write ? ["OK"] : trial === "batch" ? large.map(r => r.value) : [item.value];
    const verify = (values: unknown[]) => {
      if (values.length !== expected.length || values.some((v, j) => v !== expected[j])) throw new Error("Incorrect values");
    };

    async function embedded() {
      const start = performance.now();
      if (trial === "rpc") verify([await env.DATABASE.getByName(name).lookup(key, 1)]);
      else if (trial === "batch") verify(await client.send(large.map(r => ["GET", r.key])));
      else if (write) verify(await client.send([["SET", key, item.value]]));
      else verify([await client.get(key)]);
      timing.embedded = performance.now() - start;
      if (second) {
        const again = performance.now();
        if (await client.get(second.key) !== second.value) throw new Error("Incorrect second GET");
        next.embedded = performance.now() - again;
      }
    }

    async function d1() {
      const start = performance.now();
      const session = env.DB.withSession(trial === "primary" ? "first-primary" : "first-unconstrained");
      const statement = trial === "batch" ? session.prepare(batch).bind(...large.map(r => r.key))
        : write ? session.prepare(upsert).bind(key, item.value) : session.prepare(point).bind(key);
      const result = await statement.run<{ value: string }>();
      verify(write ? [result.meta.changes === 1 ? "OK" : null] : result.results.map(r => r.value));
      timing.d1 = performance.now() - start;
      timing.route = route(result.meta);
      if (second) {
        const again = performance.now();
        const read = await session.prepare(point).bind(second.key).run<{ value: string }>();
        if (read.results.length !== 1 || read.results[0]?.value !== second.value) throw new Error("Incorrect second SELECT");
        next.d1 = performance.now() - again;
        next.route = route(read.meta);
      }
    }

    for (const fn of row.d1First ? [d1, embedded] : [embedded, d1]) {
      try {
        await fn();
      } catch {
        return new Response(null, { status: 502, headers: { "x-bench-failed": fn === d1 ? "d1" : "embedded" } });
      }
    }
    return Response.json(row, { headers: { "cache-control": "no-store" } });
  },
} satisfies ExportedHandler<Env>;
