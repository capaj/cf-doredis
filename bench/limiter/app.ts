import { Redis, RedisDO, type RateLimitOptions } from "../../src/index";
import { asBytes } from "../../src/store";
import { decodeUtf8, encodeUtf8 } from "../../src/types";
import { locationCodes } from "../duel/location";
import { checkWindow, type Counter } from "./kv";
import { bursts, concurrency, quota, rounds, trials, type Burst, type Row, type Trial } from "./cases";

type Env = { DATABASE: DurableObjectNamespace<LimiterDB>; BENCH_TOKEN: string };
const windowMs = 900_000;
const sql = (trial: Trial) => trial === "sql" || trial === "sdk" || trial === "sqlDenied";

export class LimiterDB extends RedisDO {
  locate() { return locationCodes(); }

  async kvLimit(key: string, options: RateLimitOptions, trial: Trial) {
    const pending = checkWindow(this.ctx.storage, key, options, trial !== "confirmed");
    if (trial === "mixed") {
      const other = await this.rateLimit(key + ":sql", options);
      if (!other.success) throw new Error("Mixed control failed");
    }
    const result = await pending;
    if (trial === "sync") await this.ctx.storage.sync();
    return result;
  }

  async verify(key: string, trial: Trial) {
    const start = performance.now();
    await this.ctx.storage.sync();
    const syncMs = performance.now() - start;
    if (sql(trial)) {
      const row = this.store.liveString(encodeUtf8(key));
      if (!row?.expire_at) throw new Error("Missing SQL counter");
      return { syncMs, used: Number(decodeUtf8(asBytes(row.val))), reset: row.expire_at };
    }
    const value = this.ctx.storage.kv.get<Counter>(key);
    if (!value) throw new Error("Missing KV counter");
    return { syncMs, ...value };
  }
}

async function measure(stub: DurableObjectStub<LimiterDB>, trial: Trial, key: string, index: number) {
  const denied = trial === "sqlDenied" || trial === "kvDenied";
  const options = { limit: denied ? 1 : rounds + 1, windowMs };
  using client = Redis.fromBinding(stub);
  const start = performance.now();
  const result = trial === "sdk" ? await client.rateLimit(key, options)
    : sql(trial) ? await stub.rateLimit(key, options) : await stub.kvLimit(key, options, trial);
  const ms = performance.now() - start;
  const state = await stub.verify(key, trial);
  if (result.success !== (!denied || index === 0) || result.limit !== options.limit ||
      state.used !== (denied ? 1 : index + 1) || result.remaining !== options.limit - state.used ||
      state.reset !== result.reset) throw new Error("Invalid decision or counter");
  return { ms, ...state };
}

export default {
  async fetch(request, env) {
    if (!env.BENCH_TOKEN || request.method !== "POST" ||
        request.headers.get("authorization") !== "Bearer " + env.BENCH_TOKEN) return new Response(null, {status: 403});
    const match = /^\/(\d)\/(locate|round|burst)\/([a-f0-9]{8})\/(\d{1,2})$/.exec(new URL(request.url).pathname);
    if (!match) return new Response(null, {status: 404});
    const [, slot, action, id, n] = match;
    const name = "limiter-" + slot;
    const stub = () => env.DATABASE.getByName(name, Number(slot) % 2 ? { locationHint: "enam" } : {});
    const index = Number(n);
    if (action === "locate") {
      const [worker, object] = await Promise.all([locationCodes(), stub().locate()]);
      return Response.json({ name, worker, object });
    }
    if (action === "burst" && index < bursts) {
      const key = id + ":burst:" + index;
      const options = { limit: quota, windowMs };
      const replies = await Promise.all(Array.from({ length: concurrency }, () => stub().kvLimit(key, options, "unconfirmed")));
      const { used, reset } = await stub().verify(key, "unconfirmed");
      if (replies.some(r => r.reset !== reset || r.limit !== quota || (!r.success && r.remaining !== 0))) {
        throw new Error("Inconsistent window");
      }
      const remaining = replies.filter(r => r.success).map(r => r.remaining).sort((a, b) => a - b);
      return Response.json({ remaining, denied: concurrency - remaining.length, used, reset } satisfies Burst);
    }
    if (action !== "round" || index > rounds) return new Response(null, { status: 400 });
    const row = {} as Row;
    for (let i = 0; i < trials.length; i++) {
      const trial = trials[(index + i) % trials.length]!;
      row[trial] = await measure(stub(), trial, id + ":" + trial, index);
    }
    return Response.json(row);
  },
} satisfies ExportedHandler<Env>;
