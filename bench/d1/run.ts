import { checkLocation, lanes, regions, samples, type Region } from "../duel/cases";
import { expected, plan, type Check, type Row, type Run } from "./cases";

const [action = "", target, slot = "", us = "", flag] = Bun.argv.slice(2);
const region = target as Region;
const weur = Bun.argv.includes("--weur");
const rerun = Bun.argv.includes("--rerun");
if (!regions.includes(region) || !["ready", "locate", "seed", "probe", "run"].includes(action) ||
    !/^\d$/.test(slot) || !/^\d$/.test(us) || (region === "us-east-1" && us !== slot) || flag !== "--bounded") {
  throw new Error("Specify action, region, local slot, US slot and --bounded");
}
const origin = await Bun.file(".bench/d1/origin").text();
const { BENCH_TOKEN } = await Bun.file(".bench/d1/secrets.json").json();
if (!BENCH_TOKEN || !/^https:\/\/cf-doredis-d1-[a-z0-9]{8}\.[a-z0-9-]+\.workers\.dev$/.test(origin)) {
  throw new Error("Expected an isolated workers.dev deployment");
}
async function invoke<T extends { region: Region } = Row>(path: string) {
  const query = `slot=${slot}&us=${us}${weur ? "&weur" : ""}${rerun ? "&rerun" : ""}`;
  const res = await fetch(`${origin}/${path}?${query}`, {
    method: "POST", redirect: "error", signal: AbortSignal.timeout(20000),
    headers: { authorization: "Bearer " + BENCH_TOKEN },
  });
  if (!res.ok) {
    const side = res.headers.get("x-bench-failed");
    throw new Error("HTTP " + res.status + (side ? " " + side : ""));
  }
  const placement = res.headers.get("cf-placement");
  const body = await res.json() as T;
  if (body.region !== region || !placement?.match(/^(local|remote)-[A-Z]{3}$/) ||
      !placement.endsWith("-" + expected[region])) throw new Error("Placement not ready");
  return { ...body, placement };
}
const trials = plan(region);
if (action === "probe") {
  for (const trial of trials) console.log(JSON.stringify(await invoke(trial + "/" + samples)));
} else if (action !== "run") {
  console.log(await invoke(action));
} else {
  const before = await invoke<Check>("locate");
  checkLocation(before, region, region + "-" + slot, before.placement);
  if (region === "eu-central-1" && (before.us?.object.cf !== "IAD" || before.us.object.trace !== "IAD")) {
    throw new Error("US object mismatch");
  }
  const started = new Date();
  const observations: Run["observations"] = [];
  const missed: Run["missed"] = [];
  let next = 0;
  await Promise.all(Array.from({ length: lanes }, async () => {
    while (next < samples * trials.length && missed.length < 10) {
      const n = next++;
      const index = Math.floor(n / trials.length);
      const trial = trials[(n + index) % trials.length]!;
      try {
        const row = await invoke(trial + "/" + index);
        if (row.placement !== before.placement || row.trial !== trial || row.index !== index) throw new Error("Unexpected sample");
        observations.push(row);
      } catch (e) {
        const message = e instanceof Error ? e.message : "";
        missed.push({ trial, index, error: /^(HTTP \d+(?: d1| embedded)?|Placement not ready|Unexpected sample)$/.test(message)
          ? message : "Invocation failed" });
      }
    }
  }));
  const finished = new Date();
  observations.sort((a, b) => a.index - b.index || trials.indexOf(a.trial) - trials.indexOf(b.trial));
  const after = await invoke<Check>("locate");
  const header = { region, started, finished, lanes, missed, before, after };
  const path = `bench/results/d1-${weur ? "weur-" : ""}${region}.json`;
  await Bun.write(path, JSON.stringify(header).slice(0, -1) + ',\n"observations":[\n' +
    observations.map(o => JSON.stringify(o)).join(",\n") + "\n]}\n");
  console.log({ ...header, invocations: observations.length });
  checkLocation(after, region, before.name, before.placement);
  if (missed.length) process.exitCode = 1;
}
