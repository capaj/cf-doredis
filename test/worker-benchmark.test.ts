import { test, expect } from "bun:test";
import { operations, routes, type Observation, type Pair } from "../bench/worker/cases";
import { targets } from "../bench/worker/config";

for (const [file, paired, regions] of [
  ["from-worker", false, targets],
  ["worker-pairs", true, targets],
  ["worker-regional", true, targets],
  ["worker-local-transports", false, ["us-east-1", "default"]],
] as const) {
  test(`${file} accounts for every invocation and failed operation`, async () => {
    const data = await Bun.file(import.meta.dir + `/../bench/results/${file}.json`).json();
    const seen = new Set<string>();
    const pending = new Set<string>();
    for (const region of regions) {
      for (let i = 0; i < 100; i++) {
        for (const op of paired ? ["first", "pipeline4k"] : ["multi"]) pending.add([region, i, op].join("/"));
      }
    }
    let failures = 0;
    for (const row of data.observations as (Observation | Pair)[]) {
      const key = [row.target, row.index, "op" in row ? row.op : "multi"].join("/");
      expect(pending.delete(key)).toBe(true);
      seen.add(key);
      if (row.target !== "default") expect(row.placement).toMatch(/^(local|remote)-[A-Z]{3}$/);
      const values = "op" in row ? [row.upstash, row.radish] :
        routes.flatMap(route => operations.map(op => row.ms[route][op]));
      for (const ms of values) {
        if (ms === null) failures++;
        else expect(Number.isFinite(ms) && ms >= 0).toBe(true);
      }
    }
    expect(failures).toBe(data.failed);
    expect(seen.size).toBe(regions.length * data.count - data.missed.length);
    expect(pending.size).toBe(data.missed.length);
  });
}
