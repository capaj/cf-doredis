import { checkLocation, lanes, regions, samples, trials, type Location, type Observation, type Region, type Row, type Run } from "./cases";

const [action = "", target, flag, option] = Bun.argv.slice(2);
const slot = option?.match(/^--regional=([0-9])$/)?.[1];
const region = target as Region;
const name = slot === undefined ? undefined : `${region}-${slot}`;
if (!regions.includes(region) || !["ready", "locate", "seed", "probe", "run", "clean"].includes(action) ||
    flag !== "--bounded" || (slot === undefined && (option !== undefined || action === "locate"))) {
  throw new Error("Provide action, region, --bounded and optionally --regional=0 through --regional=9");
}
const dir = ".bench/duel/";
const origin = (await Bun.file(dir + "origin").text()).trim();
const { BENCH_TOKEN } = await Bun.file(dir + "secrets.json").json();
if (!BENCH_TOKEN || !/^https:\/\/cf-doredis-duel-[a-z0-9]{8}\.[a-z0-9-]+\.workers\.dev$/.test(origin)) {
  throw new Error("Expected an isolated workers.dev deployment");
}
async function invoke<T extends { region: Region } = Row>(path: string) {
  const url = new URL("/" + path, origin);
  if (slot !== undefined) url.searchParams.set("regional", slot);
  const res = await fetch(url, {
    method: "POST", redirect: "error", signal: AbortSignal.timeout(20000),
    headers: { authorization: "Bearer " + BENCH_TOKEN },
  });
  if (!res.ok) throw new Error("HTTP " + res.status);
  const placement = res.headers.get("cf-placement");
  const body = await res.json() as T;
  if (body.region !== region || !placement?.match(/^(local|remote)-[A-Z]{3}$/)) {
    throw new Error("Placement not ready");
  }
  return { ...body, placement };
}
if (action === "probe") {
  for (const trial of trials) console.log(await invoke(trial + "/0"));
} else if (action !== "run") {
  console.log(await invoke(action));
} else {
  const ready = await invoke("ready");
  const before = name ? await invoke<Location>("locate") : undefined;
  if (before && name) checkLocation(before, region, name, ready.placement);
  const started = new Date();
  const observations: Observation[] = [];
  const missed: Run["missed"] = [];
  let failed = 0;
  let next = 0;
  await Promise.all(Array.from({ length: lanes }, async () => {
    while (next < samples * trials.length && missed.length + failed < 10) {
      const n = next++;
      const index = Math.floor(n / trials.length);
      const trial = trials[(n + index) % trials.length]!;
      try {
        const row = await invoke(trial + "/" + index);
        if (row.placement !== ready.placement || row.trial !== trial || row.index !== index || row.name !== name) {
          throw new Error("Unexpected sample");
        }
        observations.push(row);
        for (const values of [row.ms, ...(row.repeat ? [row.repeat] : [])]) {
          if (values.embedded === null || values.upstash === null) failed++;
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : "";
        missed.push({ trial, index, error: /^(HTTP \d+|Placement not ready|Unexpected sample)$/.test(message)
          ? message : "Invocation failed" });
      }
    }
  }));
  observations.sort((a, b) => a.index - b.index || trials.indexOf(a.trial) - trials.indexOf(b.trial));
  const finished = new Date();
  const location = before ? { before, after: await invoke<Location>("locate") } : undefined;
  const header = { region, started, finished, lanes, missed, location };
  const path = `bench/results/duel-${name ? "regional-" : ""}${region}.json`;
  await Bun.write(path, JSON.stringify(header).slice(0, -1) + ',\n"observations":[\n' +
    observations.map(o => JSON.stringify(o)).join(",\n") + "\n]}\n");
  console.log({ ...header, placement: ready.placement, invocations: observations.length, failed });
  if (location && name) checkLocation(location.after, region, name, ready.placement);
  if (missed.length || failed) process.exitCode = 1;
}
