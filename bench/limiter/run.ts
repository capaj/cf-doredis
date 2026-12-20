import { strict as assert } from "node:assert";
import {
  bursts, cacheTrials, concurrency, quota, rounds, trials,
  type Burst, type CacheRow, type Row, type StringRow, type Increments,
} from "./cases";
import { cacheSummary, packingSummary, stringSummary } from "./summary";
import { layouts, type measurePacking } from "./packing";

const [action, slot, flag] = Bun.argv.slice(2);
if (!["locate", "run", "cache", "strings", "packing"].includes(action!) || !slot?.match(/^\d$/) || flag !== "--bounded") {
  throw new Error("Usage: bun bench/limiter/run.ts <locate|run|cache|strings|packing> <slot 0..9> --bounded");
}
const dir = ".bench/limiter/";
const origin = (await Bun.file(dir + "origin").text()).trim();
const { BENCH_TOKEN } = await Bun.file(dir + "secrets.json").json();
assert(/^https:\/\/cf-doredis-limiter-[a-z0-9]{8}\.[a-z0-9-]+\.workers\.dev$/.test(origin) && BENCH_TOKEN);
const id = crypto.randomUUID().slice(0, 8);

async function call<T>(path: string, index = 0) {
  const response = await fetch([origin, slot, path, id, index].join("/"), {
    method: "POST", redirect: "error", signal: AbortSignal.timeout(10000),
    headers: { authorization: "Bearer " + BENCH_TOKEN },
  });
  assert(response.ok, path + " HTTP " + response.status);
  const placement = response.headers.get("cf-placement");
  assert(placement && /^(local|remote)-IAD$/.test(placement), "Worker placement " + placement);
  return { placement, data: await response.json() as T };
}
type Codes = { trace: string; cf: string };
async function locate() {
  const { placement, data } = await call<{ name: string; worker: Codes; object: Codes }>("locate");
  return { placement, ...data };
}

function record(path: string, header: object, observations: unknown[]) {
  return Bun.write(path, JSON.stringify(header).slice(0, -1) + ',\n"observations":[\n' +
    observations.map(row => JSON.stringify(row)).join(",\n") + "\n]}\n");
}

if (action === "packing") {
  const started = new Date();
  const results = [];
  for (const index of layouts.keys()) {
    const {placement, data} = await call<Awaited<ReturnType<typeof measurePacking>>>("packing", index);
    results.push({placement, ...data});
  }
  console.log(packingSummary({results}));
  await Bun.write(dir + "packing.json", JSON.stringify({started, finished: new Date(), results}, null, 2) + "\n");
  process.exit(0);
}
const before = await locate();
console.log(before);
if (action === "locate") process.exit(0);
assert.deepEqual(before.worker, { trace: "IAD", cf: "IAD" });
assert.deepEqual(before.object, before.worker);
assert.equal(before.name, "limiter-" + slot);
if (action === "strings") {
  const warmup = await call<StringRow>("strings");
  assert.equal(warmup.placement, before.placement);
  const started = new Date().toISOString();
  const observations: StringRow[] = [];
  for (let i = 1; i <= rounds; i++) {
    const {placement, data} = await call<StringRow>("strings", i);
    assert.equal(placement, before.placement);
    observations.push(data);
  }
  const checks: Increments[] = [];
  for (let i = 0; i < bursts; i++) {
    const {placement, data} = await call<Increments>("increments", i);
    assert.equal(placement, before.placement);
    checks.push(data);
  }
  const finished = new Date().toISOString();
  const header = {started, finished, before, after: await locate(), checks};
  console.log(stringSummary({...header, observations}));
  await record(dir + "strings.json", header, observations);
  process.exit(0);
}
if (action === "cache") {
  const warmup = await call<CacheRow>("cache");
  assert.equal(warmup.placement, before.placement);
  const started = new Date().toISOString();
  const observations: CacheRow[] = [];
  for (let i = 1; i <= rounds; i++) {
    const {placement, data} = await call<CacheRow>("cache", i);
    assert.equal(placement, before.placement);
    for (const trial of cacheTrials) {
      if (trial.startsWith("hit")) assert.equal(data[trial].reset, warmup.data[trial].reset);
    }
    observations.push(data);
  }
  const finished = new Date().toISOString();
  const header = {started, finished, before, after: await locate()};
  console.log(cacheSummary({...header, observations}));
  await record(dir + "cache.json", header, observations);
  process.exit(0);
}
const warmup = await call<Row>("round");
assert.equal(warmup.placement, before.placement);
const started = new Date();
const observations = [];
for (let i = 1; i <= rounds; i++) {
  const { placement, data } = await call<Row>("round", i);
  assert.equal(placement, before.placement);
  for (const trial of trials) {
    const { ms, syncMs, used, reset } = data[trial];
    assert(Number.isFinite(ms) && ms >= 0 && Number.isFinite(syncMs) && syncMs >= 0);
    if (trial !== "fresh") assert.equal(reset, warmup.data[trial].reset);
    assert.equal(used, trial.endsWith("Denied") || trial === "fresh" ? 1 : i + 1);
  }
  if (i === 1) console.table(data);
  observations.push(data);
}
const checks = [];
for (let i = 0; i < bursts; i++) {
  const { placement, data } = await call<Burst>("burst", i);
  assert.equal(placement, before.placement);
  assert.deepEqual(data.remaining, Array.from({length: quota}, (_, n) => n));
  assert.equal(data.denied, concurrency - quota);
  assert.equal(data.used, quota);
  checks.push(data);
}
const finished = new Date();
const after = await locate();
assert.deepEqual(after, before);
const path = dir + "results.json";
const header = { started, finished, before, after, checks };
await record(path, header, observations);
console.log({ started, finished, path });
