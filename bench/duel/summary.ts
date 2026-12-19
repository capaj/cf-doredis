import { checkPlacement, checkRpc, lanes, operations, regions, samples, trials, type Operation, type Region, type Run } from "./cases";

export const labels: Record<Operation, string> = {
  get: "First GET · 256 B",
  repeat: "Second GET · 256 B",
  get1k: "GET · 1 KiB",
  get4k: "GET · 4 KiB",
  batch: "Pipeline · 8 × 4 KiB",
  set: "SET EX · 256 B",
  auto: "Automatic pipeline · 8 × 4 KiB",
  chain: "Three dependent GETs · three SDK calls",
};
const order: Operation[] = ["get", "repeat", "get1k", "get4k", "batch", "auto", "set", "chain"];

function percentiles(ms: number[]) {
  const sorted = [...ms].sort((a, b) => a - b);
  return [50, 95, 99].map(p => sorted[Math.ceil(p * ms.length / 100) - 1]!);
}

export function summarize(run: Run, region: Region, regional = false) {
  const rows = run.observations;
  const placement = rows[0]?.placement;
  if (run.region !== region || run.missed.length || rows.length !== samples * trials.length ||
      !placement?.match(/^(local|remote)-[A-Z]{3}$/)) throw new Error("Missing samples or placement");
  const name = run.location?.before.name;
  if (run.lanes !== lanes || !name || !new RegExp(`^${regional ? region : "shared"}-[0-9]$`).test(name)) {
    throw new Error("Unexpected database topology");
  }
  checkPlacement(run.location.before, region, name, placement, regional);
  checkPlacement(run.location.after, region, name, placement, regional);
  const seen = new Set<string>();
  for (const row of rows) {
    checkRpc(row);
    const key = row.trial + "/" + row.index;
    if (row.region !== region || row.name !== name || row.placement !== placement || !trials.includes(row.trial) ||
        !Number.isInteger(row.index) || row.index < 0 || row.index >= samples || seen.has(key) ||
        !!row.repeat !== (row.trial === "get")) throw new Error("Invalid observation " + key);
    seen.add(key);
  }
  const metrics = order.map(op => {
    const pairs = rows.filter(r => r.trial === (op === "repeat" ? "get" : op))
      .map(row => op === "repeat" ? row.repeat! : row.ms);
    const times = (side: "embedded" | "upstash") => pairs.map(pair => {
      const ms = pair[side];
      if (ms === null || !Number.isFinite(ms) || ms < 0) throw new Error("Invalid timing for " + op);
      return ms;
    });
    const a = times("embedded"), b = times("upstash");
    const delta = a.map((v, i) => v - b[i]!);
    return {
      op, embedded: percentiles(a), upstash: percentiles(b), medianDelta: percentiles(delta)[0],
      wins: delta.filter(d => d < 0).length, ties: delta.filter(d => d === 0).length,
      losses: delta.filter(d => d > 0).length,
    };
  });
  const gets = rows.filter(row => row.trial === "get");
  const totals = (side: "embedded" | "upstash") => gets.map(row => row.ms[side]! + row.repeat![side]!);
  const local = totals("embedded"), remote = totals("upstash");
  const sequential = {
    embedded: percentiles(local), upstash: percentiles(remote),
    wins: local.filter((ms, i) => ms < remote[i]!).length,
  };
  return { placement, metrics, sequential };
}

async function* runs(regional: boolean) {
  let sharedName: string | undefined;
  for (const region of regions) {
    const file = `../results/duel-${regional ? "regional-" : ""}${region}.json`;
    const run = await Bun.file(import.meta.dir + "/" + file).json() as Run;
    const result = summarize(run, region, regional);
    const { name, worker, object, upstash } = run.location.before;
    if (!regional && sharedName && name !== sharedName) throw new Error("Different shared objects");
    sharedName = name;
    const city = (colo: string) => colo === "IAD" ? "Ashburn (IAD)" : "Frankfurt (FRA)";
    yield { file, run, name, caller: city(worker.cf!), database: city(object.cf!), upstash, ...result };
  }
}

export async function readmeTable(regional = false) {
  const lines = [
    "| Worker | Database | First GET | Next GET | 8 GETs | SET EX | 3 linked GETs |",
    "| --- | --- | ---: | ---: | ---: | ---: | ---: |",
  ];
  for await (const { caller, database, upstash, metrics } of runs(regional)) {
    const values = (side: "embedded" | "upstash") => ["get", "repeat", "batch", "set", "chain"]
      .map(op => metrics.find(m => m.op === op)![side].slice(0, 2).join(" / ")).join(" | ");
    lines.push(
      `| ${caller} | cf-doredis · ${database} | ${values("embedded")} |`,
      `| ${caller} | Upstash · N. Virginia (\`${upstash.primary}\`) | ${values("upstash")} |`);
  }
  return lines.join("\n");
}

export async function report(regional = false) {
  const lines = [
    regional ? "# One cf-doredis object per Worker location" : "# Both databases in Northern Virginia",
    "",
    "Both clients run in the same deployed Worker. Times include the current cf-doredis RPC client or Upstash REST client. " +
      "Each cell gives p50 / p95 / p99 in milliseconds by nearest rank. " +
      "Δ is the median paired difference in milliseconds, cf-doredis minus Upstash. " +
      "Wins, ties and losses are from cf-doredis’s perspective. See the [method](README.md).",
  ];
  for await (const { file, run, name, caller, database, upstash, metrics, sequential } of runs(regional)) {
    lines.push("", `## Worker in ${caller}`, "",
      "| Client | Worker execution | Database location |",
      "| --- | --- | --- |",
      `| cf-doredis RPC | ${caller} | ${database} · \`${name}\` |`,
      `| Upstash REST | ${caller} | Northern Virginia (\`${upstash.primary}\`) · serving member and primary |`, "",
      `[${run.observations.length} invocations](${file}) from ${run.started} to ${run.finished}. ` +
        `${samples} pairs per operation. All ${(operations.length * samples).toLocaleString("en-US")} pairs validated.`, "",
      "| Operation | cf-doredis | Upstash | Δ | Wins | Ties | Losses |",
      "| --- | ---: | ---: | ---: | ---: | ---: | ---: |");
    for (const r of metrics) lines.push(
      `| ${labels[r.op]} | ${r.embedded.join(" / ")} | ${r.upstash.join(" / ")} | ${r.medianDelta} | ${r.wins} | ${r.ties} | ${r.losses} |`);
    lines.push("", `For both sequential 256 B GETs together, cf-doredis took ${sequential.embedded.join(" / ")} ms ` +
      `and Upstash took ${sequential.upstash.join(" / ")} ms. cf-doredis won ${sequential.wins} of ${samples} pairs. ` +
      "Each total sums the two measured durations in the same invocation before computing percentiles.");
  }
  return lines.join("\n") + "\n";
}

if (import.meta.main) {
  const regional = Bun.argv.includes("--regional");
  if (Bun.argv.includes("--readme")) {
    console.log(await readmeTable(regional));
    process.exit(0);
  }
  const text = await report(regional);
  const file = Bun.file(import.meta.dir + (regional ? "/regional.md" : "/results.md"));
  if (Bun.argv[2] === "--write") await Bun.write(file, text);
  else if (Bun.argv[2] === "--check") {
    if (await file.text() !== text) throw new Error("Regenerate the two-region report");
  } else console.log(text);
}
