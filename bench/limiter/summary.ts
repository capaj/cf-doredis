import { strict as assert } from "node:assert";
import {
  bursts, cacheTrials, concurrency, quota, rounds, trials, type Burst, type CacheRow, type Row, type Trial,
  stringTrials, type StringRow, type Increments,
} from "./cases";

type Codes = { trace: string; cf: string };
type Location = { name: string; worker: Codes; object: Codes; placement: string };
type Run<T> = {
  started: string;
  finished: string;
  before: Location;
  after: Location;
  observations: T[];
};

const labels: Record<Trial, string> = {
  fast: "SDK default, open window",
  fresh: "SDK default, new window",
  sdk: "SDK strict, open window",
  switch: "SDK strict on a window started in fast mode",
  fastDenied: "SDK default, denied",
  sql: "cf-doredis SQL via direct RPC",
  confirmed: "DO KV, confirmed",
  unconfirmed: "DO KV, allowUnconfirmed",
  wrapped: "DO KV, allowUnconfirmed inside transactionSync",
  sync: "DO KV, allowUnconfirmed with sync before reply",
  mixed: "DO KV, allowUnconfirmed plus a confirmed SQL write",
  sqlDenied: "SQL, denied",
  kvDenied: "DO KV, denied",
};

function times(ms: number[]) {
  assert(ms.every(v => Number.isFinite(v) && v >= 0));
  ms.sort((a, b) => a - b);
  return [0.5, 0.95].map(p => ms[Math.ceil(p * ms.length) - 1]).join(" / ");
}

function validateRun(run: Run<unknown>) {
  const { before, after, observations } = run;
  assert(Date.parse(run.started) < Date.parse(run.finished));
  assert.deepEqual(before, after);
  assert.match(before.name, /^limiter-\d$/);
  assert.match(before.placement, /^(local|remote)-IAD$/);
  assert.deepEqual(before.worker, { trace: "IAD", cf: "IAD" });
  assert.deepEqual(before.object, before.worker);
  assert.equal(observations.length, rounds);
}

export function stringSummary(run: Run<StringRow> & {checks: Increments[]}) {
  validateRun(run);
  assert.equal(run.checks.length, bursts);
  for (const check of run.checks) {
    assert.equal(check.stored, concurrency);
    assert.deepEqual(check.replies, Array.from({length: concurrency}, (_, i) => i + 1));
  }
  const lines = ["| SDK operation | Mode | Latency (ms) | Follow-up sync (ms) |", "| --- | --- | ---: | ---: |"];
  for (const trial of stringTrials) {
    const samples = run.observations.map(row => row[trial]);
    const incr = trial.startsWith("incr");
    const ttl = trial.startsWith("ttl");
    let deadline = Date.parse(run.finished);
    for (const [i, sample] of samples.entries()) {
      assert.equal(sample.count, incr ? i + 2 : null);
      if (ttl) {
        assert(sample.reset !== null && sample.reset >= deadline + 1000);
        deadline = sample.reset;
      } else assert.equal(sample.reset, null);
    }
    const label = incr ? "INCR" : ttl ? "SET EX" : "SET";
    const mode = trial.endsWith("Strict") ? "Strict" : "Default";
    lines.push(`| ${label} | ${mode} | ${times(samples.map(v => v.ms))} | ${times(samples.map(v => v.syncMs))} |`);
  }
  return lines.join("\n");
}

export function cacheSummary(run: Run<CacheRow>) {
  validateRun(run);
  const lines = ["| SDK operation | Mode | Latency (ms) | Follow-up sync (ms) |", "| --- | --- | ---: | ---: |"];
  for (const trial of cacheTrials) {
    const samples = run.observations.map(row => row[trial]);
    const loader = trial.startsWith("loader");
    const hit = trial.startsWith("hit");
    for (const sample of samples) {
      assert.equal(sample.calls, Number(loader));
      assert(sample.reset > Date.parse(run.finished));
      if (hit) assert.equal(sample.reset, samples[0]!.reset);
    }
    const label = hit ? "Cache hit" : loader ? "Loader miss" : "Ready value miss";
    const mode = trial.endsWith("Strict") ? "Strict" : "Default";
    lines.push(`| ${label} | ${mode} | ${times(samples.map(v => v.ms))} | ${times(samples.map(v => v.syncMs))} |`);
  }
  return lines.join("\n");
}

export function summary(run: Run<Row> & { checks: Burst[] }) {
  validateRun(run);
  const { observations, checks } = run;
  assert.equal(checks.length, bursts);
  for (const check of checks) {
    assert.equal(check.used, quota);
    assert.equal(check.denied, concurrency - quota);
    assert.deepEqual(check.remaining, Array.from({length: quota}, (_, n) => n));
  }
  const lines = [
    "| Operation | Decision (ms) | Follow-up sync (ms) |",
    "| --- | ---: | ---: |",
  ];
  for (const trial of trials) {
    const samples = observations.map(row => row[trial]);
    for (const [i, sample] of samples.entries()) {
      assert.equal(sample.used, trial.endsWith("Denied") || trial === "fresh" ? 1 : i + 2);
      if (trial !== "fresh") assert.equal(sample.reset, samples[0]!.reset);
      assert(sample.reset > Date.parse(run.finished));
    }
    const decision = times(samples.map(s => s.ms));
    const sync = times(samples.map(s => s.syncMs));
    lines.push(`| ${labels[trial]} | ${decision} | ${sync} |`);
  }
  const pending = observations.filter(row => row.fast.syncMs > 0).length;
  const faster = observations.filter(row => row.fast.ms < row.sdk.ms).length;
  lines.push("", `The SDK default returned sooner than strict mode in ${faster} of ${rounds} rounds. ` +
    `The follow-up sync took measurable time in ${pending} of those ${rounds} default trials.`);
  return lines.join("\n");
}

if (import.meta.main) {
  const mode = Bun.argv[2] === "--cache" ? "cache" : Bun.argv[2] === "--strings" ? "strings" : "limiter";
  const file = Bun.argv[mode === "limiter" ? 2 : 3] ?? import.meta.dir + "/../results/" + mode + "-default.json";
  console.log(({cache: cacheSummary, strings: stringSummary, limiter: summary})[mode](await Bun.file(file).json()));
}
