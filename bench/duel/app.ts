import { Redis, RedisDO } from "../../src/index";
import { locationCodes } from "./location";
import { fixtures } from "../worker/cases";
import { rest } from "../worker/clients";
import { memberRegions, pair, samples, trials, type Region, type Row, type Timing, type Trial } from "./cases";

export class BenchmarkDB extends RedisDO {
  #fastWrites = 0;

  constructor(...args: ConstructorParameters<typeof RedisDO>) {
    super(...args);
    const strings = this.store.fastStrings!;
    const put = strings.put.bind(strings);
    strings.put = (key, value, mode, previous) => {
      put(key, value, mode, previous);
      if (mode === "fast") this.#fastWrites++;
    };
  }

  async locate() {
    return { ...await locationCodes(), fastWrites: this.#fastWrites };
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

async function locateUpstash(env: Env) {
  const res = await fetch(env.UPSTASH_URL, {
    method: "POST", redirect: "manual", signal: AbortSignal.timeout(5000),
    headers: { authorization: "Bearer " + env.UPSTASH_TOKEN, "content-type": "application/json" },
    body: JSON.stringify(["INFO"]),
  });
  if (!res.ok) throw new Error("Upstash location probe failed");
  return memberRegions((await res.json() as {result: string}).result);
}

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
    const regional = url.searchParams.has("regional");
    const slot = url.searchParams.get(regional ? "regional" : "shared");
    if (!slot || !/^[0-9]$/.test(slot)) return new Response(null, { status: 400 });
    const name = `${regional ? region : "shared"}-${slot}`;
    if (path === "/locate") {
      const locationHint = !regional || region === "us-east-1" ? "enam" : "weur";
      const stub = env.DATABASE.getByName(name, Number(slot) % 2 ? { locationHint } : {});
      const [worker, object, upstash] = await Promise.all([locationCodes(), stub.locate(), locateUpstash(env)]);
      return Response.json({ region, ingress, name, worker, object, upstash });
    }
    using db = Redis.fromBinding(env.DATABASE.getByName(name), { automaticDeserialization: false, timeoutMs: 5000 });
    const redis = rest(env.UPSTASH_URL, env.UPSTASH_TOKEN, path.startsWith("/auto/"));
    const prefix = env.PREFIX + ":" + name;
    const { small, medium, large, chain, writeKey, seed } = dataset("{" + prefix + "}");
    if (path === "/seed" && (region === "us-east-1" || regional)) {
      const pipeline = redis.pipeline();
      const rpc = db.pipeline();
      for (const { key, value } of seed) {
        rpc.set(key, value, { ex: ttl, nx: true });
        pipeline.set(key, value, { ex: ttl, nx: true });
      }
      const local = await rpc.exec();
      const remote = await pipeline.exec();
      const ok = [local, remote].every(replies => replies.length === seed.length && replies.every(v => v === "OK"));
      return Response.json({ region, ok, keys: seed.length }, { status: ok ? 200 : 502 });
    }
    if (path === "/clean") {
      const keys = seed.map(r => r.key);
      const embedded = await db.del(...keys);
      return Response.json({ region, embedded, upstash: await redis.del(...keys) });
    }
    const match = /^\/([a-z0-9]+)\/(\d{1,3})$/.exec(path);
    const trial = match?.[1] as Trial;
    const index = Number(match?.[2]);
    if (!trials.includes(trial) || !(index < samples)) return new Response(null, { status: 404 });
    const i = index % small.length;
    const row: Row = { index, trial, ingress, region, ms: blank(), name };
    if (trial === "get") row.repeat = blank();
    for (const provider of pair(index, trial)) {
      const embedded = provider === "embedded";
      const client = embedded ? db : redis;
      const item = (trial === "get1k" ? medium : trial === "get4k" ? large : small)[i]!;
      const start = performance.now();
      try {
        let ok: boolean;
        if (trial === "batch" || trial === "auto") {
          let answers: unknown[];
          if (trial === "auto") {
            answers = await Promise.all(large.map(r => client.get(r.key)));
          } else {
            const pipeline: { get(k: string): unknown; exec(): Promise<unknown[]> } = client.pipeline();
            for (const r of large) pipeline.get(r.key);
            answers = await pipeline.exec();
          }
          ok = answers.length === large.length && answers.every((v, j) => v === large[j]!.value);
        } else if (trial === "set") {
          ok = await client.set(writeKey(i), item.value, { ex: ttl }) === "OK";
        } else if (trial === "chain") {
          const link = chain[i]!;
          const user = await client.get<string>(link.session);
          const profile = user === link.user && await client.get<string>(user);
          ok = profile === link.profile && await client.get(profile) === item.value;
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
    const autoPipelines = trial === "auto" ? Reflect.get(redis, "pipelineCounter") : undefined;
    return Response.json({ ...row, rpc: db.stats, autoPipelines }, { headers: { "cache-control": "no-store" } });
  },
} satisfies ExportedHandler<Env>;
