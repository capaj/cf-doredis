import { strict as assert } from "node:assert";
import { bursts, concurrency, quota, rounds, trials, type Burst, type Row, type Trial } from "./cases";

type Codes = { trace: string; cf: string };
type Location = { name: string; worker: Codes; object: Codes; placement: string };
type Run = {
  started: string;
  finished: string;
  before: Location;
  after: Location;
  observations: Row[];
  checks: Burst[];
};

const labels: Record<Trial, string> = {
  sdk: "cf-doredis SQL via SDK",
  sql: "cf-doredis SQL via direct RPC",
  confirmed: "DO KV, confirmed",
  unconfirmed: "DO KV, allowUnconfirmed",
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

export function summary(run: Run) {
  const { before, after, observations, checks } = run;
  assert(Date.parse(run.started) < Date.parse(run.finished));
  assert.deepEqual(before, after);
  assert.match(before.name, /^limiter-\d$/);
  assert.match(before.placement, /^(local|remote)-IAD$/);
  assert.deepEqual(before.worker, { trace: "IAD", cf: "IAD" });
  assert.deepEqual(before.object, before.worker);
  assert.equal(observations.length, rounds);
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
      assert.equal(sample.used, trial.endsWith("Denied") ? 1 : i + 2);
      assert.equal(sample.reset, samples[0]!.reset);
      assert(sample.reset > Date.parse(run.finished));
    }
    const decision = times(samples.map(s => s.ms));
    const sync = times(samples.map(s => s.syncMs));
    lines.push(`| ${labels[trial]} | ${decision} | ${sync} |`);
  }
  const pending = observations.filter(row => row.unconfirmed.syncMs > 0).length;
  const faster = observations.filter(row => row.unconfirmed.ms < row.confirmed.ms).length;
  lines.push("", `Unconfirmed KV returned sooner than confirmed KV in ${faster} of ${rounds} rounds. ` +
    `The follow-up sync took measurable time in ${pending} of those ${rounds} unconfirmed trials.`);
  return lines.join("\n");
}

if (import.meta.main) {
  const file = Bun.argv[2] ?? import.meta.dir + "/../results/limiter.json";
  console.log(summary(await Bun.file(file).json()));
}
