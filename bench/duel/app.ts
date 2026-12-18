import { BenchmarkDB as EmbeddedDB } from "../embedded/owner";
import { fixtures } from "../worker/cases";
import { direct, rest } from "../worker/clients";
import { pair, samples, trials, type Region, type Row, type Timing, type Trial } from "./cases";

async function locationCodes() {
  const [trace, cf] = await Promise.all([
    fetch("https://www.cloudflare.com/cdn-cgi/trace", { cache: "no-store" }),
    fetch("https://workers.cloudflare.com/cf.json", { cache: "no-store" }),
  ]);
  if (!trace.ok || !cf.ok) throw new Error("Location check failed");
  return {
    trace: (await trace.text()).match(/^colo=([A-Z]{3})$/m)?.[1] ?? null,
    cf: (await cf.json() as { colo?: string }).colo ?? null,
  };
}

export class BenchmarkDB extends EmbeddedDB {
  async locate() {
    return locationCodes();
  }
}

type Env = {
  DATABASE: DurableObjectNamespace<BenchmarkDB> & DurableObjectNamespace;
  REGION: Region;
  UPSTASH_URL: string;
  UPSTASH_TOKEN: string;
  BENCH_TOKEN: string;
  PREFIX: string;
};

const ttl = 1800;
const script = "local k=KEYS[1] for i=1,3 do k=redis.call('GET',k) end return k";

function dataset(prefix: string) {
  const small = fixtures(prefix, 256);
  const medium = fixtures(prefix, 1024);
  const large = fixtures(prefix, 4096);
  const chain = small.map((row, i) => ({
    session: prefix + ":session:" + i, user: prefix + ":user:" + i, profile: row.key,
  }));
  const writeKey = (i: number) => prefix + ":write:" + i;
  const seed = [...small, ...medium, ...large, ...chain.flatMap(({ session, user, profile }, i) => [
    { key: session, value: user }, { key: user, value: profile }, { key: writeKey(i), value: "seed" },
  ])];
  return { small, medium, large, chain, writeKey, seed };
}

const blank = (): Timing => ({ embedded: null, upstash: null });

export default {
  async fetch(request, env) {
    if (!env.BENCH_TOKEN || request.headers.get("authorization") !== "Bearer " + env.BENCH_TOKEN ||
        request.method !== "POST") return new Response(null, { status: 403 });
    const url = new URL(request.url);
    const path = url.pathname;
    const ingress = String(request.cf?.colo ?? "unknown");
    const region = env.REGION;
    if (path === "/ready") return Response.json({ ingress, region });
    const slot = url.searchParams.get("regional");
    if (slot !== null && !/^[0-9]$/.test(slot)) return new Response(null, { status: 400 });
    const name = slot === null ? "default" : `${region}-${slot}`;
    if (path === "/locate" && slot !== null) {
      const locationHint = region === "us-east-1" ? "enam" : "weur";
      const stub = env.DATABASE.getByName(name, Number(slot) % 2 ? { locationHint } : {});
      const [worker, object] = await Promise.all([locationCodes(), stub.locate()]);
      return Response.json({ region, ingress, name, worker, object });
    }
    const db = direct(env.DATABASE, name);
    const redis = rest(env.UPSTASH_URL, env.UPSTASH_TOKEN);
    const prefix = slot === null ? env.PREFIX : env.PREFIX + ":" + region;
    const { small, medium, large, chain, writeKey, seed } = dataset("{" + prefix + "}");
    if (path === "/seed" && (region === "us-east-1" || slot !== null)) {
      const pipeline = redis.pipeline();
      for (const { key, value } of seed) pipeline.set(key, value, { ex: ttl, nx: true });
      const local = await db.send(seed.map(({ key, value }) => ["SET", key, value, "EX", ttl, "NX"]));
      const remote = await pipeline.exec();
      const ok = [local, remote].every(replies => replies.length === seed.length && replies.every(v => v === "OK"));
      return Response.json({ region, ok, keys: seed.length }, { status: ok ? 200 : 502 });
    }
    if (path === "/clean") {
      const keys = seed.map(r => r.key);
      const [embedded] = await db.send([["DEL", ...keys]]);
      return Response.json({ region, embedded, upstash: await redis.del(...keys) });
    }
    const match = /^\/([a-z0-9]+)\/(\d{1,3})$/.exec(path);
    const trial = match?.[1] as Trial;
    const index = Number(match?.[2]);
    if (!trials.includes(trial) || !(index < samples)) return new Response(null, { status: 404 });
    const i = index % small.length;
    const row: Row = { index, trial, ingress, region, ms: blank(), ...(slot !== null && { name }) };
    if (trial === "get") row.repeat = blank();
    for (const provider of pair(index, trial)) {
      const embedded = provider === "embedded";
      const client = embedded ? db : redis;
      const item = (trial === "get1k" ? medium : trial === "get4k" ? large : small)[i]!;
      const start = performance.now();
      try {
        let ok: boolean;
        if (trial === "batch") {
          const pipeline: { get(k: string): unknown; exec(): Promise<unknown[]> } = client.pipeline();
          for (const r of large) pipeline.get(r.key);
          const answers = await pipeline.exec();
          ok = answers.length === large.length && answers.every((v, j) => v === large[j]!.value);
        } else if (trial === "set") {
          ok = await client.set(writeKey(i), item.value, { ex: ttl }) === "OK";
        } else if (trial === "chain") {
          const key = chain[i]!.session;
          const answer = embedded ? await env.DATABASE.getByName(name).lookup(key, 3)
            : await redis.eval(script, [key], []);
          ok = answer === item.value;
        } else if (trial === "rpc" && embedded) {
          ok = await env.DATABASE.getByName(name).lookup(item.key, 1) === item.value;
        } else {
          ok = await client.get(item.key) === item.value;
        }
        if (ok) row.ms[provider] = performance.now() - start;
        if (row.repeat) {
          const other = small[(i + 1) % small.length]!;
          const again = performance.now();
          if (await client.get(other.key) === other.value) row.repeat[provider] = performance.now() - again;
        }
      } catch {
        continue;
      }
    }
    return Response.json(row, { headers: { "cache-control": "no-store" } });
  },
} satisfies ExportedHandler<Env>;
