import { expect, test } from "bun:test";
import { publishedSummary } from "../bench/writes/summary";
import { width, type Row } from "../bench/writes/cases";

test("deployed write latency and HTTP response tables reproduce from all samples", async () => {
  const report = await Bun.file(import.meta.dir + "/../bench/writes/README.md").text();
  expect(report).toContain(await publishedSummary());
});

test("unchanged deadlines reduce row writes, while TTL refreshes still update the index", async () => {
  for (const baseline of [true, false]) {
    const file = import.meta.dir + "/../bench/results/writes" + (baseline ? "-v0.3.0" : "") + ".json";
    const { observations }: { observations: Row[] } = await Bun.file(file).json();
    for (const row of observations) {
      expect(row.keep.writes).toBe(baseline ? 2 : 1);
      expect(row.duplicate.writes).toBe(baseline ? 1 : 0);
      expect([row.set.writes, row.ttl.writes, row.refresh.writes]).toEqual([1, 2, 2]);
      expect([row.sequential.writes, row.automatic.writes, row.multi.writes]).toEqual(Array(3).fill(2 * width));
    }
  }
});
