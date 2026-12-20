import { Redis, RedisDO, type RateLimitOptions } from "../../src/index";
import { FastStrings } from "../../src/fast-strings";
import { Meter } from "../../src/meter";
import { asBytes } from "../../src/store";
import { decodeUtf8, encodeUtf8 } from "../../src/types";
import { locationCodes } from "../duel/location";
import { checkWindow, type Counter } from "./kv";
import { keys, layouts, measurePacking, packingKey, payload } from "./packing";
import {
  bursts, cacheTrials, concurrency, quota, rounds, trials, type Burst, type CacheRow, type CacheTrial, type Row, type Trial,
  stringTrials, type StringTrial, type StringRow, type Increments,
} from "./cases";

type Env = { DATABASE: DurableObjectNamespace<LimiterDB>; BENCH_TOKEN: string };
const windowMs = 900_000;
const strict = (trial: Trial) => trial === "sql" || trial === "sdk" || trial === "sqlDenied";
const sdk = (trial: Trial) => ["sdk", "fast", "fresh", "switch", "fastDenied"].includes(trial);

export class LimiterDB extends RedisDO {
  locate() { return locationCodes(); }

  async footprint() {
    await this.ctx.storage.sync();
    if (!this.meter) throw new Error("Enable DOREDIS_METRICS");
    const {boot, rowsWritten, kvReads, kvWrites, setAlarms} = this.meter;
    return {boot, rowsWritten, kvReads, kvWrites, setAlarms, bytes: this.ctx.storage.sql.databaseSize};
  }

  coldReads(cache: boolean) {
    const meter = new Meter();
    const fresh = new FastStrings(this.ctx.storage, meter);
    fresh.nextExpiry();
    const startup = meter.kvReads;
    for (let i = 0; i < keys; i++) {
      const row = fresh.get(encodeUtf8(packingKey(i)));
      const expected = payload(keys + i, cache);
      if (!row?.value || row.value.length !== expected.length || row.value.some((b, n) => b !== expected[n]) ||
          (row.reset !== null) !== cache) throw new Error("Cold read failed");
    }
    return {startup, kvReads: meter.kvReads - startup};
  }

  async verifyString(key: string) {
    const start = performance.now();
    await this.ctx.storage.sync();
    const syncMs = performance.now() - start;
    const row = this.store.liveString(encodeUtf8(key));
    if (row?.type !== "string") throw new Error("Missing string");
    return {syncMs, reset: row.expire_at, value: decodeUtf8(asBytes(row.val)), fast: !!row.kv};
  }

  async kvLimit(key: string, options: RateLimitOptions, trial: Trial) {
    const invoke = () => checkWindow(this.ctx.storage, key, options, trial !== "confirmed");
    let pending: ReturnType<typeof invoke>;
    if (trial === "wrapped") {
      this.ctx.storage.transactionSync(() => { pending = invoke() });
    } else {
      pending = invoke();
    }
    if (trial === "mixed") {
      const other = await this.rateLimit(key + ":sql", {...options, strict: true});
      if (!other.success) throw new Error("Mixed control failed");
    }
    const result = await pending!;
    if (trial === "sync") await this.ctx.storage.sync();
    return result;
  }

  async verify(key: string, trial: Trial) {
    const start = performance.now();
    await this.ctx.storage.sync();
    const syncMs = performance.now() - start;
    if (strict(trial) || sdk(trial)) {
      const row = this.store.liveString(encodeUtf8(key));
      if (!row?.expire_at) throw new Error("Missing cf-doredis counter");
      return { syncMs, used: Number(decodeUtf8(asBytes(row.val))), reset: row.expire_at };
    }
    const value = this.ctx.storage.kv.get<Counter>(key);
    if (!value) throw new Error("Missing KV counter");
    return { syncMs, ...value };
  }
}

async function measureCache(stub: DurableObjectStub<LimiterDB>, trial: CacheTrial, id: string, index: number) {
  const hit = trial.startsWith("hit");
  const strict = trial.endsWith("Strict");
  const key = [id, trial, hit ? 0 : index].join(":");
  const value = key.padEnd(1024, "x");
  const options = { px: windowMs, strict };
  let calls = 0;
  const load = async () => { calls++; return value };
  using client = Redis.fromBinding(stub);
  const start = performance.now();
  const result = await client.getOrSet(key, trial.startsWith("value") ? value : load, options);
  const ms = performance.now() - start;
  const state = await stub.verifyString(key);
  if (!state.reset || result !== value || state.value !== value || state.fast === strict ||
      calls !== Number(trial.startsWith("loader") || (hit && index === 0))) throw new Error("Unexpected cache fill");
  return {ms, syncMs: state.syncMs, reset: state.reset, calls};
}

async function measureString(stub: DurableObjectStub<LimiterDB>, trial: StringTrial, id: string, index: number) {
  const strict = trial.endsWith("Strict");
  const incr = trial.startsWith("incr");
  const ttl = trial.startsWith("ttl");
  const key = id + ":" + trial;
  const value = (index + ":" + key).padEnd(256, "x");
  const options = ttl ? {strict, ex: 900 + index} : {strict};
  using client = Redis.fromBinding(stub);
  const start = performance.now();
  const reply = incr ? await client.incr(key, options) : await client.set(key, value, options);
  const ms = performance.now() - start;
  const state = await stub.verifyString(key);
  if (state.fast === strict || (state.reset !== null) !== ttl ||
      reply !== (incr ? index + 1 : "OK") || state.value !== (incr ? String(reply) : value)) {
    throw new Error("Incorrect string write");
  }
  return {ms, syncMs: state.syncMs, reset: state.reset, count: incr ? Number(reply) : null};
}

async function measure(stub: DurableObjectStub<LimiterDB>, trial: Trial, key: string, index: number) {
  const denied = trial.endsWith("Denied");
  const options = { limit: denied ? 1 : rounds + 1, windowMs, strict: strict(trial) || (trial === "switch" && index > 0) };
  if (trial === "fresh") key += ":" + index;
  using client = Redis.fromBinding(stub);
  const start = performance.now();
  const result = sdk(trial) ? await client.rateLimit(key, options)
    : strict(trial) ? await stub.rateLimit(key, options) : await stub.kvLimit(key, options, trial);
  const ms = performance.now() - start;
  const state = await stub.verify(key, trial);
  if (result.success !== (!denied || index === 0) || result.limit !== options.limit ||
      state.used !== (denied || trial === "fresh" ? 1 : index + 1) || result.remaining !== options.limit - state.used ||
      state.reset !== result.reset) throw new Error("Invalid decision or counter");
  return { ms, ...state };
}

export default {
  async fetch(request, env) {
    if (!env.BENCH_TOKEN || request.method !== "POST" ||
        request.headers.get("authorization") !== "Bearer " + env.BENCH_TOKEN) return new Response(null, {status: 403});
    const match = /^\/(\d)\/(locate|round|burst|cache|strings|increments|packing)\/([a-f0-9]{8})\/(\d{1,2})$/.exec(new URL(request.url).pathname);
    if (!match) return new Response(null, {status: 404});
    const [, slot, action, id, n] = match;
    const name = "limiter-" + slot;
    const stub = () => env.DATABASE.getByName(name, Number(slot) % 2 ? { locationHint: "enam" } : {});
    const index = Number(n);
    if (action === "packing" && index < layouts.length) {
      const fresh = env.DATABASE.getByName("packing-" + id + "-" + index, {locationHint: "enam"});
      return Response.json(await measurePacking(fresh, layouts[index]!));
    }
    if (action === "locate") {
      const [worker, object] = await Promise.all([locationCodes(), stub().locate()]);
      return Response.json({ name, worker, object });
    }
    if (action === "strings" && index <= rounds) {
      const row = {} as StringRow;
      for (let i = 0; i < stringTrials.length; i++) {
        const trial = stringTrials[(index + i) % stringTrials.length]!;
        row[trial] = await measureString(stub(), trial, id!, index);
      }
      return Response.json(row);
    }
    if (action === "increments" && index < bursts) {
      const key = id + ":increments:" + index;
      const replies = await Promise.all(Array.from({length: concurrency}, async () => {
        using client = Redis.fromBinding(stub());
        return Number(await client.incr(key));
      }));
      const {value, fast} = await stub().verifyString(key);
      if (!fast) throw new Error("Expected fast counter");
      return Response.json({replies: replies.sort((a, b) => a - b), stored: Number(value)} satisfies Increments);
    }
    if (action === "cache" && index <= rounds) {
      const row = {} as CacheRow;
      for (let i = 0; i < cacheTrials.length; i++) {
        const trial = cacheTrials[(index + i) % cacheTrials.length]!;
        row[trial] = await measureCache(stub(), trial, id!, index);
      }
      return Response.json(row);
    }
    if (action === "burst" && index < bursts) {
      const key = id + ":burst:" + index;
      const options = { limit: quota, windowMs };
      const replies = await Promise.all(Array.from({ length: concurrency }, () => stub().rateLimit(key, options)));
      const { used, reset } = await stub().verify(key, "fast");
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
