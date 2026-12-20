import { checkPlacement, firstTrials, lanes, samples, type FirstTrial, type Placement, type Timing } from "./cases";
import { pairedStats, percentiles } from "./summary";

export type FirstRow = {
  index: number;
  variant: FirstTrial;
  name: string;
  region: "us-east-1";
  placement: string;
  ms: Timing;
  get?: Timing;
};
export type FirstRun = {
  started: string;
  finished: string;
  lanes: number;
  location: {before: Placement; after: Placement};
  observations: FirstRow[];
};
type Test = keyof typeof firstTrials;

export function summarizeFirst(test: Test, run: FirstRun) {
  const cases = firstTrials[test];
  const {name, placement} = run.location.before;
  if (!/^shared-[0-9]$/.test(name) || run.lanes !== lanes || run.observations.length !== samples * cases.length ||
      !(Date.parse(run.started) < Date.parse(run.finished))) throw new Error("Incomplete first GET run");
  for (const point of [run.location.before, run.location.after]) checkPlacement(point, "us-east-1", name, placement, false);
  return cases.map(variant => {
    const rows = run.observations.filter(row => row.variant === variant).sort((a, b) => a.index - b.index);
    if (rows.length !== samples) throw new Error("Missing " + variant);
    const times = (side: keyof Timing) => rows.map((row, i) => {
      const ms = row.ms[side];
      if (row.index !== i || row.name !== name || row.placement !== placement || row.region !== "us-east-1" ||
          ms === null || !Number.isFinite(ms) || ms < 0) throw new Error("Invalid observation for " + variant);
      if (test === "overlap") {
        const get = row.get?.[side];
        if (get == null || !Number.isFinite(get) || get < 0 || get > ms) throw new Error("Invalid GET time");
      }
      return ms;
    });
    const total = pairedStats(times("embedded"), times("upstash"));
    const get = test === "overlap" ? {
      embedded: percentiles(rows.map(row => row.get!.embedded!)),
      upstash: percentiles(rows.map(row => row.get!.upstash!)),
    } : undefined;
    return {variant, ...total, get};
  });
}

const labels: Record<FirstTrial, string> = {
  sdk: "SDK", combined: "GET and return session", direct: "Direct RPC", fetch: "Stub fetch", echo: "Echo only",
  lazy0: "0 ms · default", early0: "0 ms · preconnect", lazy5: "5 ms · default", early5: "5 ms · preconnect",
  lazy10: "10 ms · default", early10: "10 ms · preconnect",
};

export async function firstTable(test: Test) {
  const file = Bun.file(import.meta.dir + "/../results/duel-" + test + ".json");
  const lines = [
    "| " + (test === "first" ? "Path" : "Simulated wait · mode") + " | cf-doredis | Upstash | Wins | Ties | Losses |",
    "| --- | ---: | ---: | ---: | ---: | ---: |",
  ];
  for (const r of summarizeFirst(test, await file.json())) {
    lines.push(`| ${labels[r.variant]} | ${r.embedded.join(" / ")} | ${r.upstash.join(" / ")} | ${r.wins} | ${r.ties} | ${r.losses} |`);
  }
  return lines.join("\n");
}

if (import.meta.main) {
  console.log(await firstTable("first"));
  console.log(await firstTable("overlap"));
}
