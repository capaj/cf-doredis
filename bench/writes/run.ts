import { strict as assert } from "node:assert";
import { cachePairs, rounds, trials, width, type Row } from "./cases";

const [action, slot, flag] = Bun.argv.slice(2);
if ((action !== "locate" && action !== "run" && action !== "cache") || !slot?.match(/^\d$/) || flag !== "--bounded") {
  throw new Error("Usage: bun bench/writes/run.ts <locate|run|cache> <slot 0..9> --bounded");
}
const dir = ".bench/writes/";
const origin = (await Bun.file(dir + "origin").text()).trim();
const { BENCH_TOKEN } = await Bun.file(dir + "secrets.json").json();
assert(/^https:\/\/cf-doredis-write-[a-z0-9]{8}\.[a-z0-9-]+\.workers\.dev$/.test(origin) && BENCH_TOKEN);

async function call<T>(path: string) {
  const response = await fetch(origin + "/" + slot + "/" + path, {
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
assert.equal(before.name, "writes-" + slot);
if (action === "cache") {
  const id = crypto.randomUUID().slice(0, 8);
  const pairs = [];
  async function fill(mode: string, index: number) {
    const start = performance.now();
    const { data, placement } = await call<{ value: string; ingress: string }>(mode + "/" + id + "/" + index);
    const ms = performance.now() - start;
    assert.equal(placement, before.placement);
    assert.equal(data.value, (id + ":" + index).padEnd(256, "x"));
    return { ms, ingress: data.ingress };
  }
  const started = new Date();
  for (let i = 0; i <= cachePairs; i++) {
    const first = i % 2 ? "background" : "await";
    const a = await fill(first, i);
    const b = await fill(i % 2 ? "await" : "background", i);
    const { data } = await call<{ ok: boolean }>("verify/" + id + "/" + i);
    if (i) pairs.push({ first, awaited: i % 2 ? b : a, background: i % 2 ? a : b, verified: data.ok });
  }
  const finished = new Date();
  const after = await locate();
  assert.deepEqual(after, before);
  await Bun.write(dir + "cache.json", JSON.stringify({started, finished, before, after, pairs}) + "\n");
  console.log({ started, finished, verified: pairs.filter(row => row.verified).length });
  process.exit(0);
}
assert((await call<{ ok: boolean }>("seed")).data.ok);
const warmup = await call<Row>("0");
console.table(warmup.data);
const started = new Date();
const observations = [];
for (let i = 1; i <= rounds; i++) {
  const { placement, data } = await call<Row>(String(i));
  assert.equal(placement, before.placement);
  for (const trial of trials) {
    const { ms, schedules, batches } = data[trial];
    assert(Number.isFinite(ms) && ms >= 0);
    assert.equal(schedules, 0);
    assert.equal(batches, trial === "sequential" ? width : trial === "raw" || trial === "sync" ? 0 : 1);
  }
  observations.push(data);
}
const finished = new Date();
const after = await locate();
assert.deepEqual(after, before);
const path = dir + "results.json";
const header = { started, finished, before, after };
await Bun.write(path, JSON.stringify(header).slice(0, -1) + ',\n"observations":[\n' +
  observations.map(row => JSON.stringify(row)).join(",\n") + "\n]}\n");
console.log({ started, finished, path });
