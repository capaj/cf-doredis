import { strict as assert } from "node:assert";
import { cachePairs, rounds, trials, width, type Row, type Trial } from "./cases";

type Location = { name: string; placement: string; object: { trace: string; cf: string }; worker: { trace: string; cf: string } };
type Session = { started: string; finished: string; before: Location; after: Location };
type Run = Session & { observations: Row[] };
type Timing = { ms: number; ingress: string };
type Cache = Session & { pairs: { awaited: Timing; background: Timing; first: string; verified: boolean }[] };

const labels: Record<Trial, string> = {
  get: "GET", raw: "Raw SQL UPDATE", sync: "Raw SQL UPDATE with explicit sync",
  direct: "SET EX via a direct test RPC", set: "SET", ttl: "SET EX", refresh: "SET EX, same bytes and new deadline",
  keep: "SET KEEPTTL, new bytes", duplicate: "SET, identical bytes and no TTL", nx: "SET NX, condition failed",
  limit: "rateLimit, admitted in an open window", sequential: "8 sequential SET EX",
  automatic: "8 auto-batched SET EX", multi: "8 SET EX in one MULTI",
};

function verify(run: Session) {
  assert(Date.parse(run.finished) > Date.parse(run.started));
  assert.deepEqual(run.after, run.before);
  assert.match(run.before.placement, /^(local|remote)-IAD$/);
  assert.match(run.before.name, /^writes-\d$/);
  assert.deepEqual(run.before.worker, { trace: "IAD", cf: "IAD" });
  assert.deepEqual(run.before.object, run.before.worker);
}

function times(values: number[]) {
  assert(values.every(v => Number.isFinite(v) && v >= 0));
  values.sort((a, b) => a - b);
  return [0.5, 0.95].map(p => Math.round(values[Math.ceil(values.length * p) - 1]!)).join(" / ");
}

export function summary(baseline: Run, current: Run, cache: Cache) {
  for (const run of [baseline, current, cache]) {
    verify(run);
    assert.deepEqual(run.before, baseline.before);
  }
  const lines = [
    "| Operation | Before (ms) | After (ms) | SQL rows written, before → after |",
    "| --- | ---: | ---: | ---: |",
  ];
  for (const trial of trials) {
    function measure(run: Run) {
      assert.equal(run.observations.length, rounds);
      const data = run.observations.map(row => row[trial]);
      const writes = data[0]!.writes;
      assert(Number.isInteger(writes) && writes >= 0);
      for (const s of data) {
        assert.equal(s.writes, writes);
        assert.equal(s.schedules, 0);
        assert.equal(s.batches, trial === "sequential" ? width : trial === "raw" || trial === "sync" ? 0 : 1);
        if (trial === "sync") assert(s.syncMs! >= 0 && s.syncMs! <= s.ms);
      }
      return { ms: times(data.map(s => s.ms)), writes };
    }
    const before = measure(baseline), after = measure(current);
    lines.push(`| ${labels[trial]} | ${before.ms} | ${after.ms} | ${before.writes} → ${after.writes} |`);
    if (trial === "sync") {
      const wait = (run: Run) => times(run.observations.map(row => row.sync.syncMs!));
      lines.push(`| Time inside sync alone | ${wait(baseline)} | ${wait(current)} | — |`);
    }
  }
  const { pairs } = cache;
  assert.equal(pairs.length, cachePairs);
  for (const [i, pair] of pairs.entries()) {
    assert.equal(pair.first, i % 2 ? "await" : "background");
    assert.equal(pair.awaited.ingress, "VIE");
    assert.equal(pair.background.ingress, "VIE");
    assert.equal(pair.verified, true);
  }
  const wins = pairs.filter(p => p.background.ms < p.awaited.ms).length;
  lines.push("", `End-to-end HTTP latency from the Bun client through Vienna (VIE) was **${times(pairs.map(p => p.awaited.ms))} ms** ` +
    `when the handler awaited the fill and **${times(pairs.map(p => p.background.ms))} ms** with \`ctx.waitUntil()\`. ` +
    `The background response arrived sooner in ${wins} of ${cachePairs} pairs. Both values were readable at every follow-up check.`);
  return lines.join("\n");
}

export async function publishedSummary() {
  const read = (suffix: string) => Bun.file(import.meta.dir + "/../results/writes" + suffix + ".json").json();
  return summary(await read("-v0.3.0"), await read(""), await read("-cache"));
}

if (import.meta.main) console.log(await publishedSummary());
