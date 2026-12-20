import { expect, test } from "bun:test";
import { latencyChart } from "../bench/duel/chart";
import { checkFastWrites, lanes, memberRegions, operations, pair, regions, samples, trials, type Run } from "../bench/duel/cases";
import { readmeTable, report, summarize } from "../bench/duel/summary";
import { firstTable, summarizeFirst, type FirstRun } from "../bench/duel/first";

for (const region of regions) {
  test(`regional ${region} checks location before and after the benchmark and for each row`, async () => {
    const run = await Bun.file(import.meta.dir + `/../bench/results/duel-regional-${region}.json`).json() as Run;
    const { metrics } = summarize(run, region, true);
    for (const r of metrics) expect(r.wins + r.ties + r.losses).toBe(samples);
    expect(() => summarize(run, region)).toThrow("Unexpected database topology");
    const checks = run.location;
    const trace = checks.after.object.trace;
    checks.after.object.trace = "XXX";
    expect(() => summarize(run, region, true)).toThrow("Location mismatch");
    checks.after.object.trace = trace;
    checks.before.upstash.local = "eu-central-1";
    expect(() => summarize(run, region, true)).toThrow("Unexpected Upstash region");
    checks.before.upstash.local = "us-east-1";
    run.observations[0]!.name = "default";
    expect(() => summarize(run, region, true)).toThrow("Invalid observation");
  });

  test(`embedded vs Upstash in ${region} has complete, balanced pairs`, async () => {
    const run = await Bun.file(import.meta.dir + `/../bench/results/duel-${region}.json`).json() as Run;
    const { metrics } = summarize(run, region);
    expect(run.lanes).toBe(lanes);
    expect(Date.parse(run.finished)).toBeGreaterThan(Date.parse(run.started));
    expect(metrics).toHaveLength(operations.length);
    for (const trial of trials) {
      expect(run.observations.filter(r => r.trial === trial && pair(r.index, trial)[0] === "embedded"))
        .toHaveLength(samples / 2);
    }
    for (const r of metrics) expect(r.wins + r.ties + r.losses).toBe(samples);
    const first = run.observations[0]!;
    first.ms.upstash = null;
    expect(() => summarize(run, region)).toThrow("Invalid timing");
    run.observations[1] = first;
    expect(() => summarize(run, region)).toThrow("Invalid observation");
  });
}

test("the shared database stays in Virginia when the Worker moves to Frankfurt", async () => {
  const run = await Bun.file(import.meta.dir + "/../bench/results/duel-eu-central-1.json").json() as Run;
  expect(run.location.before.worker.cf).toBe("FRA");
  expect(run.location.before.object.cf).toBe("IAD");
  const check = () => summarize(run, "eu-central-1");
  const after = run.location.after;
  after.object = after.worker;
  expect(check).toThrow("Location mismatch");
  after.object = run.location.before.object;
  after.upstash.members.push("eu-central-1");
  expect(check).toThrow("Unexpected Upstash region");
  after.upstash.members.pop();
  after.upstash.primary = "eu-central-1";
  expect(check).toThrow("Unexpected Upstash region");
});

test("both clients batch concurrent reads and the current binding reuses its RPC session", async () => {
  const run = await Bun.file(import.meta.dir + "/../bench/results/duel-us-east-1.json").json() as Run;
  const check = () => summarize(run, "us-east-1");
  const auto = run.observations.find(row => row.trial === "auto")!;
  auto.autoPipelines = 2;
  expect(check).toThrow("Unexpected Upstash pipeline count");
  auto.autoPipelines = 1;
  auto.rpc.messages = 8;
  expect(check).toThrow("Unexpected RPC counters");
  auto.rpc.messages = 1;
  run.observations.find(row => row.trial === "chain")!.rpc.connections = 3;
  expect(check).toThrow("Unexpected RPC counters");
});

test("Upstash INFO retains region evidence without storing member identifiers", () => {
  const info = "local_member:us-east-1-a\r\nprimary_member:us-east-1-b\r\nall_members:us-east-1-a,us-east-1-b\r\n";
  expect(memberRegions(info)).toEqual({local: "us-east-1", primary: "us-east-1", members: ["us-east-1", "us-east-1"]});
  expect(() => memberRegions("local_member:us-east-1-a")).toThrow("Missing Upstash region");
});

test("the published paired latency tables reproduce from the deployed runs", async () => {
  expect(await report()).toBe(await Bun.file(import.meta.dir + "/../bench/duel/results.md").text());
  expect(await report("regional")).toBe(await Bun.file(import.meta.dir + "/../bench/duel/regional.md").text());
  expect(await report("fast")).toBe(await Bun.file(import.meta.dir + "/../bench/duel/fast.md").text());
});

test("the fast benchmark rejects missing counters and fallback writes", async () => {
  const { location } = await Bun.file(import.meta.dir + "/../bench/results/duel-fast-us-east-1.json").json() as Run;
  checkFastWrites(location);
  location.after.object.fastWrites! -= 1;
  expect(() => checkFastWrites(location)).toThrow("Expected one fast write");
  delete location.before.object.fastWrites;
  expect(() => checkFastWrites(location)).toThrow("Expected one fast write");
});

test("the Upstash comparison chart reproduces from the fast Ashburn run", async () => {
  const asset = "../assets/ashburn-latency.svg";
  expect(await Bun.file(import.meta.dir + "/" + asset).text()).toBe(await latencyChart());
  expect(await Bun.file(import.meta.dir + "/../docs/vs-upstash.md").text()).toContain(`](${asset})`);
});

test("the first GET comparison includes session setup and both providers' waits", async () => {
  const report = await Bun.file(import.meta.dir + "/../bench/duel/first.md").text();
  for (const test of ["first", "overlap"] as const) {
    expect(report).toContain(await firstTable(test));
    const data = await Bun.file(import.meta.dir + `/../bench/results/duel-${test}.json`).json() as FirstRun;
    for (const result of summarizeFirst(test, data)) {
      expect(result.wins + result.losses + result.ties).toBe(samples);
    }
    if (test === "overlap") {
      for (const row of data.observations) {
        const delay = Number(row.variant.match(/\d+$/)![0]);
        for (const side of ["embedded", "upstash"] as const) {
          expect(row.ms[side]! - row.get![side]!).toBeGreaterThanOrEqual(delay);
        }
      }
      const get = data.observations[0]!.get!;
      const original = get.embedded;
      get.embedded = null;
      expect(() => summarizeFirst(test, data)).toThrow("Invalid GET time");
      get.embedded = original;
    }
    data.observations[0]!.index = 1;
    expect(() => summarizeFirst(test, data)).toThrow("Invalid observation");
  }
});

test("the project README shows the measured locations and latencies for each setup", async () => {
  const readme = await Bun.file(import.meta.dir + "/../README.md").text();
  const parts = readme.split("#### One cf-doredis database per Worker region");
  expect(parts[0]).toContain(await readmeTable());
  expect(parts[1]).toContain(await readmeTable("regional"));
});
