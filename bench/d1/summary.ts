import { checkLocation, lanes, regions, samples, type Region } from "../duel/cases";
import { d1First, expected, plan, type Op, type Run, type Timing } from "./cases";

const labels: Record<Op, string> = {
  get: "First GET · 256 B", repeat: "Second GET · 256 B", get1k: "GET · 1 KiB", get4k: "GET · 4 KiB",
  batch: "Eight 4 KiB GETs · one call", rpc: "GET · 256 B via DO RPC", primary: "GET · forced D1 primary",
  set: "SET · 256 B", after: "GET immediately after SET", shared: "GET · US object from Frankfurt",
};

function stats(values: number[]) {
  const sorted = [...values].sort((a, b) => a - b);
  return [50, 95, 99].map(p => sorted[Math.ceil(p * sorted.length / 100) - 1]!);
}

export function summarize(run: Run, region: Region, usName: string, primaryRegion: "WEUR" | "ENAM") {
  const trials = plan(region);
  const { name, placement } = run.before;
  if (run.region !== region || run.lanes !== lanes || run.missed.length ||
      run.observations.length !== samples * trials.length || !new RegExp(`^${region}-[0-9]$`).test(name) ||
      !["local-", "remote-"].some(p => placement === p + expected[region])) throw new Error("Missing samples or placement");
  for (const check of [run.before, run.after]) {
    checkLocation(check, region, name, placement);
    if (region === "us-east-1" ? name !== usName :
        check.us?.name !== usName || check.us.object.trace !== "IAD" || check.us.object.cf !== "IAD") {
      throw new Error("Shared DO mismatch");
    }
  }
  const seen = new Set<string>();
  const cases = new Map<Op, Timing[]>();
  function add(op: Op, t: Timing) {
    const { route } = t;
    if (![t.d1, t.embedded, route.sqlMs, route.reads, route.writes].every(v => Number.isFinite(v) && v >= 0) ||
        !route.region || typeof route.primary !== "boolean" || (route.primary && route.region !== primaryRegion) ||
        ((op === "primary" || op === "set") && !route.primary) ||
        (op === "set" ? !route.writes : route.writes !== 0)) throw new Error("Invalid timing or routing");
    if (!cases.has(op)) cases.set(op, []);
    cases.get(op)!.push(t);
  }
  for (const row of run.observations) {
    const { trial, index } = row;
    const id = trial + "/" + index;
    if (row.region !== region || row.placement !== placement || row.name !== (trial === "shared" ? usName : name) ||
        !trials.includes(trial) || !Number.isInteger(index) || index < 0 || index >= samples || seen.has(id) ||
        row.d1First !== d1First(trial, index) || !!row.next !== (trial === "get" || trial === "set")) {
      throw new Error("Unexpected observation " + id);
    }
    seen.add(id);
    add(trial, row.timing);
    if (row.next) add(trial === "get" ? "repeat" : "after", row.next);
  }
  return [...cases].map(([op, pairs]) => {
    const delta = pairs.map(p => p.d1 - p.embedded);
    const routes = new Map<string, number>();
    for (const { route } of pairs) {
      const key = [route.region, route.colo, route.primary ? "primary" : "replica"].filter(Boolean).join(" ");
      routes.set(key, (routes.get(key) ?? 0) + 1);
    }
    return {
      op, label: labels[op], embedded: stats(pairs.map(p => p.embedded)), d1: stats(pairs.map(p => p.d1)),
      delta: stats(delta)[0], wins: delta.filter(d => d < 0).length, ties: delta.filter(d => d === 0).length,
      losses: delta.filter(d => d > 0).length, sql: stats(pairs.map(p => p.route.sqlMs))[0],
      routes: [...routes].map(([k, v]) => k + " × " + v).join(", "),
    };
  });
}

export async function report() {
  const lines = [
    "# Replicated D1 and embedded cf-doredis",
    "",
    "Time inside the calling Worker in milliseconds. Each latency cell gives p50 / p95 / p99 by nearest rank. " +
      "Δ is median paired D1 time minus cf-doredis time. Wins, ties and losses are from D1’s perspective. " +
      "D1 SQL is the median internal SQL duration in ms. See [method and interpretation](README.md).",
  ];
  for (const prefix of ["", "weur-"]) {
    const hint = prefix ? "WEUR" : "ENAM";
    let usName = "";
    for (const region of regions) {
      const file = `../results/d1-${prefix}${region}.json`;
      const run = await Bun.file(import.meta.dir + "/" + file).json() as Run;
      if (region === "us-east-1") usName = run.before.name;
      const metrics = summarize(run, region, usName, hint);
      lines.push("", `## ${expected[region]} Worker · ${hint} primary hint`, "",
        `[${run.observations.length} invocations](${file}) from ${run.started} to ${run.finished}. ` +
        `${metrics.length * samples} validated timings per provider, ${samples} pairs per operation.`, "",
        "| Operation | cf-doredis | D1 | Δ | Wins | Ties | Losses | D1 SQL | D1 route |",
        "| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |");
      for (const r of metrics) lines.push(
        `| ${r.label} | ${r.embedded.join(" / ")} | ${r.d1.join(" / ")} | ${r.delta} | ${r.wins} | ${r.ties} | ${r.losses} | ${r.sql} | ${r.routes} |`);
    }
  }
  return lines.join("\n") + "\n";
}

if (import.meta.main) {
  const text = await report();
  const file = Bun.file(import.meta.dir + "/results.md");
  if (Bun.argv[2] === "--write") await Bun.write(file, text);
  else if (Bun.argv[2] === "--check") {
    if (await file.text() !== text) throw new Error("Regenerate D1 results");
  } else console.log(text);
}
