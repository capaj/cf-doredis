import { operations, regions, samples, trials, type Operation, type Region, type Run } from "./cases";

export const labels: Record<Operation, string> = {
  get: "First GET · 256 B",
  repeat: "Second GET · 256 B",
  get1k: "GET · 1 KiB",
  get4k: "GET · 4 KiB",
  batch: "Pipeline · 8 × 4 KiB",
  set: "SET EX · 256 B",
  rpc: "GET · 256 B via RPC vs REST",
  chain: "Three linked GETs · one RPC vs EVAL",
};
const order: Operation[] = ["get", "repeat", "get1k", "get4k", "batch", "set", "rpc", "chain"];

function percentiles(ms: number[]) {
  const sorted = [...ms].sort((a, b) => a - b);
  return [50, 95, 99].map(p => sorted[Math.ceil(p * ms.length / 100) - 1]!);
}

export function summarize(run: Run, region: Region) {
  const rows = run.observations;
  const placement = rows[0]?.placement;
  if (run.region !== region || run.missed.length || rows.length !== samples * trials.length ||
      !placement?.match(/^(local|remote)-[A-Z]{3}$/)) throw new Error("Missing samples or placement");
  const seen = new Set<string>();
  for (const row of rows) {
    const key = row.trial + "/" + row.index;
    if (row.region !== region || row.placement !== placement || !trials.includes(row.trial) ||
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
  return { placement, metrics };
}

export async function report() {
  const lines = [
    "# Embedded cf-radish and Upstash Redis",
    "",
    "Time inside the calling Worker in milliseconds. Each cell gives p50 / p95 / p99 by nearest rank. " +
      "Δ is the median paired difference in milliseconds, cf-radish minus Upstash. " +
      "Wins, ties and losses are from cf-radish’s perspective. See the [method](README.md).",
  ];
  for (const region of regions) {
    const file = `../results/duel-${region}.json`;
    const run = await Bun.file(import.meta.dir + "/" + file).json() as Run;
    const { placement, metrics } = summarize(run, region);
    lines.push("", `## ${placement.split("-")[1]} · ${region}`, "",
      `[${run.observations.length} invocations](${file}) from ${run.started} to ${run.finished}. ` +
        `${samples} pairs per operation. All ${operations.length * samples} pairs validated.`, "",
      "| Operation | cf-radish | Upstash | Δ | Wins | Ties | Losses |",
      "| --- | ---: | ---: | ---: | ---: | ---: | ---: |");
    for (const r of metrics) lines.push(
      `| ${labels[r.op]} | ${r.embedded.join(" / ")} | ${r.upstash.join(" / ")} | ${r.medianDelta} | ${r.wins} | ${r.ties} | ${r.losses} |`);
  }
  return lines.join("\n") + "\n";
}

if (import.meta.main) {
  const text = await report();
  const file = Bun.file(import.meta.dir + "/results.md");
  if (Bun.argv[2] === "--write") await Bun.write(file, text);
  else if (Bun.argv[2] === "--check") {
    if (await file.text() !== text) throw new Error("Regenerate the two-region report");
  } else console.log(text);
}
