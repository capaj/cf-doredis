import { paths, type Sample } from "./app";

const [mode, flag] = Bun.argv.slice(2);
if (!["ready", "seed", "probe", "sdk", "run", "clean"].includes(mode ?? "") || flag !== "--bounded") {
  throw new Error("Specify ready, seed, probe, sdk, run or clean and --bounded");
}
const { BENCH_TOKEN, OWNER } = await Bun.file(".bench/inside/keys.json").json();
if (!BENCH_TOKEN || !/^https:\/\/cf-doredis-in-[a-z0-9]{10}\.[a-z0-9-]+\.workers\.dev$/.test(OWNER)) {
  throw new Error("Expected an isolated workers.dev deployment");
}
const urls = { same: OWNER, separate: OWNER.replace(".", "-app.") };
type Caller = keyof typeof urls;
async function invoke(side: Caller, path: string) {
  const response = await fetch(urls[side] + "/" + path, {
    method: "POST", redirect: "error", signal: AbortSignal.timeout(15000),
    headers: { authorization: "Bearer " + BENCH_TOKEN },
  });
  if (!response.ok) throw new Error(`${side} /${path} returned HTTP ${response.status}`);
  return response.json();
}

if (mode === "run") {
  const started = new Date();
  const observations = [];
  let failed = 0;
  for (let i = 0; i < 200; i++) {
    const pair = {} as Record<Caller, Sample>;
    const order: Caller[] = i % 2 ? ["separate", "same"] : ["same", "separate"];
    for (const side of order) {
      const row = await invoke(side, String(i)) as Sample;
      pair[side] = row;
      for (const path of paths) if (row.ms[path] === null) failed++;
    }
    observations.push(pair);
  }
  const header = { started, finished: new Date(), failed };
  await Bun.write("bench/results/embedded.json", JSON.stringify(header).slice(0, -1) +
    ',\n"observations":[\n' + observations.map(o => JSON.stringify(o)).join(",\n") + "\n]}\n");
  console.log({ ...header, pairs: observations.length });
  if (failed) process.exitCode = 1;
} else if (mode === "seed" || mode === "clean") {
  console.log(mode, await invoke("same", mode));
} else {
  for (const side of ["same", "separate"] as const) {
    console.log(side, await invoke(side, mode === "probe" ? "0" : mode!));
  }
}
