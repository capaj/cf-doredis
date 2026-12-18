import { expect, test } from "bun:test";
import { lanes, operations, pair, regions, samples, trials, type Run } from "../bench/duel/cases";
import { report, summarize } from "../bench/duel/summary";

for (const region of regions) {
  test(`regional ${region} checks location before and after the benchmark and for each row`, async () => {
    const run = await Bun.file(import.meta.dir + `/../bench/results/duel-regional-${region}.json`).json() as Run;
    const { metrics } = summarize(run, region, true);
    for (const r of metrics) expect(r.wins + r.ties + r.losses).toBe(samples);
    expect(() => summarize(run, region)).toThrow("Unexpected database topology");
    const checks = run.location!;
    const trace = checks.after.object.trace;
    checks.after.object.trace = "XXX";
    expect(() => summarize(run, region, true)).toThrow("Location mismatch");
    checks.after.object.trace = trace;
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

test("the published paired latency tables reproduce from both deployed runs", async () => {
  expect(await report()).toBe(await Bun.file(import.meta.dir + "/../bench/duel/results.md").text());
  expect(await report(true)).toBe(await Bun.file(import.meta.dir + "/../bench/duel/regional.md").text());
});
