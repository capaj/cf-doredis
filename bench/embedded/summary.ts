import { paths, type Path, type Sample } from "./app";

type Pair = { same: Sample; separate: Sample };
const { observations: pairs, failed } = await Bun.file("bench/results/embedded.json").json() as {
  observations: Pair[]; failed: number;
};
if (failed || pairs.length !== 200 || pairs.some(({same, separate}) => same.colo !== separate.colo)) {
  throw new Error("Expected 200 validated pairs from matched callers");
}
const stats = (values: number[]) => {
  const sorted = [...values].sort((a, b) => a - b);
  const pct = (p: number) => sorted[Math.ceil(sorted.length * p / 100) - 1];
  return { p50: pct(50), p95: pct(95), p99: pct(99) };
};
const times = (side: keyof Pair, path: Path) => pairs.map(pair => {
  const ms = pair[side].ms[path];
  if (ms === null || !Number.isFinite(ms) || ms < 0) throw new Error("Invalid sample");
  return ms;
});
const compare = (a: number[], b: number[]) => {
  const diff = a.map((v, i) => v - b[i]!);
  return { faster: diff.filter(v => v < 0).length, ties: diff.filter(v => v === 0).length,
    medianDeltaMs: stats(diff).p50 };
};

console.log("Worker colos", [...new Set(pairs.map(pair => pair.same.colo))]);
for (const path of paths) {
  const same = times("same", path), separate = times("separate", path);
  console.log(path, { same: stats(same), separate: stats(separate), paired: compare(same, separate) });
}
for (const side of ["same", "separate"] as const) {
  console.log(side, {
    embeddedVsThree: compare(times(side, "oneCall"), times(side, "threeCalls")),
    bindingVsPublic: compare(times(side, "bindingGet"), times(side, "publicGet")),
  });
}
