import { operations, routes, type Observation, type Pair } from "./cases";
import { targets } from "./config";

function percentiles(seq: (number | null)[]) {
  const values = seq.filter(v => v !== null).sort((a,b) => a - b);
  const pct = (p: number) => values[Math.ceil(values.length * p / 100) - 1] ?? null;
  return [pct(50), pct(95), pct(99)].map(v => v ?? "–").join(" / ");
}

function results(observations: (Observation | Pair)[], paired: boolean) {
  return targets.flatMap(target => {
    const samples = observations.filter(o => o.target === target);
    const locations = new Set(samples.map(location));
    return [...locations].sort().flatMap(colo => {
      const group = samples.filter(o => location(o) === colo);
      return operations.flatMap(op => {
        const rows = group.flatMap(s => "op" in s ? (s.op === op ? [s] : []) : [{
          upstash: s.ms.upstash[op], radish: s.ms.radish[op],
        }]);
        if (!rows.length) return [];
        const timings = paired
          ? [percentiles(rows.map(r => r.upstash)), percentiles(rows.map(r => r.radish))]
          : routes.map(route => percentiles(group.map(s => (s as Observation).ms[route][op])));
        let wins = 0, ties = 0, pairs = 0;
        for (const { radish: a, upstash: b } of rows) {
          if (a === null || b === null) continue;
          pairs++;
          if (a < b) wins++;
          if (a === b) ties++;
        }
        const city = colo + (target === "default" ? " (default)" : "");
        return ["| " + [city, op, ...timings, pairs, wins, ties].join(" | ") + " |"];
      });
    });
  });
}

function location(sample: Observation | Pair) {
  return sample.placement?.split("-").at(-1) ?? (sample.target === "default" ? sample.ingress : "unverified");
}

if (import.meta.main) {
  const shared = await Bun.file("bench/results/from-worker.json").json();
  const local = await Bun.file("bench/results/worker-local-transports.json").json();
  const pairs = await Bun.file("bench/results/worker-pairs.json").json();
  const regional = await Bun.file("bench/results/worker-regional.json").json();
  const pairTable = (run: { observations: Pair[]; failed: number; missed: unknown[] }) => [
    `Returned ${run.observations.length} invocations with ${run.failed} failed route operations and ${run.missed.length} missing invocations.`,
    "",
    "| Execution | Operation | Upstash REST | cf-doredis REST | Pairs | Wins | Ties |",
    "| --- | --- | --- | --- | ---: | ---: | ---: |",
    ...results(run.observations, true),
  ];
  const multiTable = (run: { observations: Observation[]; failed: number; missed: unknown[] }) => [
    `Returned ${run.observations.length} invocations with ${run.failed} failed route operations and ${run.missed.length} missing invocations.`,
    "",
    "| Execution | Operation | Upstash REST | cf-doredis REST | cf-doredis WS | Direct binding | Pairs | Wins | Ties |",
    "| --- | --- | --- | --- | --- | --- | ---: | ---: | ---: |",
    ...results(run.observations, false),
  ];
  const lines = [
    "# Worker measurements",
    "",
    "Milliseconds per complete operation as p50 / p95 / p99, nearest rank. Each pipeline reads eight distinct keys. " +
      "Wins count strictly faster public cf-doredis REST calls across matched REST pairs. " +
      "See the [method and interpretation](README.md), [public pairs](../results/worker-pairs.json) and [multi-call observations](../results/from-worker.json).",
    "",
    "## One public request per provider per Worker invocation",
    "",
    ...pairTable(pairs),
    "",
    "## Six separate cf-doredis databases against the same single Upstash endpoint",
    "",
    "This [placement experiment](../results/worker-regional.json) changes the topology. Each caller initializes an independent database. There is no replication.",
    "",
    ...pairTable(regional),
    "",
    "## Multiple operations per invocation against one shared database",
    "",
    ...multiTable(shared),
    "",
    "## Multiple operations against independent regional databases",
    "",
    "Only Ashburn and the default placement ran this [transport check](../results/worker-local-transports.json).",
    "",
    ...multiTable(local),
    "",
  ];
  const output = lines.join("\n");
  if (Bun.argv.includes("--write")) await Bun.write("bench/worker/results.md", output);
  else if (Bun.argv.includes("--check")) {
    if (await Bun.file("bench/worker/results.md").text() !== output) throw new Error("Stale results");
  } else process.stdout.write(output);
}
