import { targets } from "./config";
import { operations, routes, type Observation, type Pair } from "./cases";

const [mode = "", flag] = Bun.argv.slice(2);
const regional = mode.startsWith("regional");
const measure = ["run", "pairs", "regional", "regional-run"].includes(mode);
if ((!measure && !["seed", "probe", "clean", "regional-seed", "regional-clean"].includes(mode)) || flag !== "--bounded") {
  throw new Error("Provide seed, probe, run, pairs, clean, regional-seed, regional, regional-run or regional-clean and --bounded");
}
const dir = ".bench/edge/";
const { BENCH_TOKEN, DOREDIS_URL } = await Bun.file(dir + "client.json").json();
if (!BENCH_TOKEN || !/^https:\/\/[a-z0-9-]+\.[a-z0-9-]+\.workers\.dev$/.test(DOREDIS_URL)) {
  throw new Error("Expected secrets for disposable workers.dev deployment");
}
const missed: {target: string; path: string; status: number}[] = [];
async function invoke(target: string, path: string) {
  const url = DOREDIS_URL.replace(".", "-" + target + ".") + (regional ? "/regional/" : "/") + path;
  const response = await fetch(url, {
    method: "POST", redirect: "error", signal: AbortSignal.timeout(60000),
    headers: { authorization: "Bearer " + BENCH_TOKEN },
  });
  const placement = response.headers.get("cf-placement");
  if (!response.ok) {
    missed.push({target, path, status: response.status});
    if (measure && missed.length < 20) return null;
    throw new Error(`${target}/${path} returned HTTP ${response.status}`);
  }
  return { ...await response.json() as Observation | Pair, target, placement };
}
if (!measure) {
  const path = mode === "probe" ? "0" : mode.replace("regional-", "");
  for (const target of regional ? targets : ["us-east-1"]) console.log(await invoke(target, path));
} else {
  const started = new Date();
  const observations: (Observation | Pair)[] = [];
  const paired = mode === "pairs" || mode === "regional";
  const selected = mode === "regional-run" ? ["us-east-1", "default"] : targets;
  const count = paired ? 200 : 100;
  const lanes = 4;
  for (let wave = 0; wave < 2; wave++) {
    await Promise.all(selected.map(async target => {
      let next = wave * count / 2;
      await Promise.all(Array.from({ length: lanes }, async () => {
        while (next < (wave + 1) * count / 2) {
          const n = next++;
          const index = paired ? Math.floor(n / 2) : n;
          const path = paired ? (n % 2 ? "pipeline4k/" : "first/") + index : String(index);
          const sample = await invoke(target, path);
          if (!sample) continue;
          if (sample.index !== index) throw new Error("Unexpected response");
          observations.push(sample);
        }
      }));
      console.log(target, wave + 1, new Date().toISOString());
    }));
  }
  observations.sort((a, b) => targets.indexOf(a.target) - targets.indexOf(b.target) || a.index - b.index);
  let failed = 0;
  for (const sample of observations) {
    if ("op" in sample) {
      if (sample.upstash === null) failed++;
      if (sample.radish === null) failed++;
    } else for (const route of routes) {
      for (const op of operations) if (sample.ms[route][op] === null) failed++;
    }
  }
  const output = { started, finished: new Date(), lanes, count, failed, missed };
  const file = regional ? (paired ? "worker-regional" : "worker-local-transports") : paired ? "worker-pairs" : "from-worker";
  const rows = observations.map(o => JSON.stringify(o)).join(",\n");
  await Bun.write("bench/results/" + file + ".json",
    JSON.stringify(output).slice(0, -1) + ',\n"observations":[\n' + rows + "\n]}\n");
  console.log({ invocations: observations.length, failed, missed });
  if (failed || missed.length) process.exitCode = 1;
}
