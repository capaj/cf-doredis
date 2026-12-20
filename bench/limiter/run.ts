import { strict as assert } from "node:assert";
import { bursts, concurrency, quota, rounds, trials, type Burst, type Row } from "./cases";

const [action, slot, flag] = Bun.argv.slice(2);
if ((action !== "locate" && action !== "run") || !slot?.match(/^\d$/) || flag !== "--bounded") {
  throw new Error("Usage: bun bench/limiter/run.ts <locate|run> <slot 0..9> --bounded");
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
  assert(placement?.match(/^(local|remote)-IAD$/), "Worker placement " + placement);
  return { placement, data: await response.json() as T };
}
type Codes = { trace: string; cf: string };
async function locate() {
  const { placement, data } = await call<{ name: string; worker: Codes; object: Codes }>("locate");
  return { placement, ...data };
}

const before = await locate();
console.log(before);
if (action === "locate") process.exit(0);
assert.deepEqual(before.worker, { trace: "IAD", cf: "IAD" });
assert.deepEqual(before.object, before.worker);
assert.equal(before.name, "limiter-" + slot);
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
await Bun.write(path, JSON.stringify(header).slice(0, -1) + ',\n"observations":[\n' +
  observations.map(row => JSON.stringify(row)).join(",\n") + "\n]}\n");
console.log({ started, finished, path });
