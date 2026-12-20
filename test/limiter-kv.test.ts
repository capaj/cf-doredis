import { expect, test } from "bun:test";
import { checkWindow, type Counter } from "../bench/limiter/kv";
import { cacheSummary, packingSummary, stringSummary, summary } from "../bench/limiter/summary";

function fixture() {
  const values = new Map<string, Counter>();
  const writes: boolean[] = [];
  return {
    kv: values, writes,
    async put(key: string, value: Counter, options: {allowUnconfirmed: boolean}) {
      values.set(key, value);
      writes.push(options.allowUnconfirmed);
    },
  };
}

test("unconfirmed decisions share the current fixed window and reject without a write", async () => {
  const store = fixture();
  const options = {limit: 5, cost: 2, windowMs: 60_000};
  const decisions = await Promise.all(Array.from({length: 32}, () => checkWindow(store, "client", options, true)));
  expect(decisions.filter(d => d.success).map(d => d.remaining)).toEqual([3, 1]);
  expect(decisions.slice(2).every(d => !d.success && d.remaining === 1)).toBe(true);
  expect(new Set(decisions.map(d => d.reset)).size).toBe(1);
  expect(store.writes).toEqual([true, true]);
  const last = await checkWindow(store, "client", {...options, cost: 1, windowMs: 120_000}, true);
  expect(last).toEqual({success: true, limit: 5, remaining: 0, reset: decisions[0]!.reset});
});

test("expired windows reset lazily and invalid costs never reach storage", async () => {
  const store = fixture();
  store.kv.set("client", {used: 9, reset: Date.now() - 1});
  const options = {limit: 2, windowMs: 60_000};
  const now = Date.now();
  const result = await checkWindow(store, "client", options, false);
  expect(result.reset).toBeGreaterThanOrEqual(now + options.windowMs);
  expect(result.remaining).toBe(1);
  await expect(checkWindow(store, "client", {...options, cost: 3}, true)).rejects.toThrow(RangeError);
  expect(store.writes).toEqual([false]);
});

test("simulated loss of an unconfirmed increment can let another caller use the same allowance", async () => {
  const store = fixture();
  const options = {limit: 2, windowMs: 60_000};
  const confirmed = {used: 1, reset: Date.now() + options.windowMs};
  store.kv.set("client", confirmed);
  const grant = () => checkWindow(store, "client", options, true);
  expect((await grant()).success).toBe(true);
  expect((await grant()).success).toBe(false);
  store.kv.set("client", confirmed);
  expect((await grant()).success).toBe(true);
});

test("the published limiter table validates the raw samples, placement and burst budgets", async () => {
  const run = await Bun.file(import.meta.dir + "/../bench/results/limiter-default.json").json();
  const doc = await Bun.file(import.meta.dir + "/../bench/limiter/README.md").text();
  expect(doc).toContain(summary(run));
  run.checks[0].remaining[0] = 1;
  expect(() => summary(run)).toThrow();
});

test("the published getOrSet table checks placement, loader calls and stable hit deadlines", async () => {
  const run = await Bun.file(import.meta.dir + "/../bench/results/cache-packed.json").json();
  const doc = await Bun.file(import.meta.dir + "/../bench/limiter/cache.md").text();
  expect(doc).toContain(cacheSummary(run));
  run.observations[0].hit.calls = 1;
  expect(() => cacheSummary(run)).toThrow();
  run.observations[0].hit.calls = 0;
  run.observations[0].hitStrict.reset++;
  expect(() => cacheSummary(run)).toThrow();
});

test("the published SET and INCR results verify changing TTLs, exact increments and placement", async () => {
  const run = await Bun.file(import.meta.dir + "/../bench/results/strings-default.json").json();
  const doc = await Bun.file(import.meta.dir + "/../bench/limiter/strings.md").text();
  expect(doc).toContain(stringSummary(run));
  run.checks[0].replies[1] = 1;
  expect(() => stringSummary(run)).toThrow();
  run.checks[0].replies[1] = 2;
  run.observations[1].ttl.reset = run.observations[0].ttl.reset;
  expect(() => stringSummary(run)).toThrow();
});

test("the deployed packing samples preserve write counts and reduce both 1 KiB footprints", async () => {
  const before = await Bun.file(import.meta.dir + "/../bench/results/packing-before.json").json();
  const after = await Bun.file(import.meta.dir + "/../bench/results/packing.json").json();
  const doc = await Bun.file(import.meta.dir + "/../bench/limiter/strings.md").text();
  for (const data of [before, after]) expect(doc).toContain(packingSummary(data));
  for (const i of [0, 2]) {
    const growth = (run: typeof before) => run.results[i].insert.bytes - run.results[i].empty.bytes;
    expect(growth(after)).toBeLessThan(0.35 * growth(before));
  }
  const rows = await Bun.file(import.meta.dir + "/../bench/results/packing-rows.json").json();
  const fast = after.results[0];
  const [atl] = rows.durableObjectsPeriodicGroups;
  expect(atl.dimensions.coloCode).toBe(fast.object.cf);
  expect(Date.parse(rows.from)).toBeLessThanOrEqual(Date.parse(after.started));
  expect(Date.parse(rows.to)).toBeGreaterThan(Date.parse(after.finished));
  expect(atl.sum.rowsWritten - fast.empty.rowsWritten).toBe(2 * fast.keys);
  after.results[0].get.kvWrites++;
  expect(() => packingSummary(after)).toThrow();
});

test("the local storage table includes both SQL and fast KV measurements", async () => {
  const doc = await Bun.file(import.meta.dir + "/../bench/limiter/strings.md").text();
  const {storage, fast} = await Bun.file(import.meta.dir + "/../bench/results/packing-local.json").json();
  expect(fast).toHaveLength(6);
  for (const [i, sample] of fast.entries()) {
    const sql = storage[i];
    expect([sample.keys, sample.bytes, sample.shuffled]).toEqual([sql.keys, sql.bytes, sql.shuffled]);
    const size = sample.bytes >= 1024 ? sample.bytes / 1024 + " KiB" : sample.bytes + " B";
    const multiplier = (s: typeof sample) => ((s.filledBytes - s.emptyBytes) / (s.keys * s.bytes)).toFixed(2);
    expect(doc).toContain(`| ${size}${sample.shuffled ? " shuffled" : ""} | ${sample.keys.toLocaleString("en-US")} | ${multiplier(sample)}× | ${multiplier(sql)}× |`);
  }
});
