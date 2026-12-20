import { checkFastWrites, checkPlacement, checkRpc, firstTrials, lanes, regions, samples, trials, type Placement, type Observation, type Region, type Run } from "./cases";
import { summarizeFirst, type FirstRow } from "./first";

const [action = "", target, flag, option] = Bun.argv.slice(2);
const [, mode = "", slot = ""] = (option ?? "--shared=0").match(/^--(shared|regional)=([0-9])$/) ?? [];
const regional = mode === "regional";
const region = target as Region;
const name = `${regional ? region : "shared"}-${slot}`;
if (!regions.includes(region) || !["ready", "locate", "seed", "probe", "run", "clean", "first", "overlap"].includes(action) ||
    flag !== "--bounded" || !mode || !slot) {
  throw new Error("Provide action, region, --bounded and --shared=N or --regional=N for a slot from 0 to 9");
}
const dir = ".bench/duel/";
const origin = (await Bun.file(dir + "origin").text()).trim();
const { BENCH_TOKEN } = await Bun.file(dir + "secrets.json").json();
if (!BENCH_TOKEN || !/^https:\/\/cf-doredis-duel-[a-z0-9]{8}\.[a-z0-9-]+\.workers\.dev$/.test(origin)) {
  throw new Error("Expected an isolated workers.dev deployment");
}
async function invoke<T extends { region: Region } = { region: Region }>(path: string) {
  const url = new URL("/" + path, origin);
  url.searchParams.set(mode, slot);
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
async function writeSamples(path: string, header: object, observations: unknown[]) {
  await Bun.write(path, JSON.stringify(header).slice(0, -1) + ',\n"observations":[\n' +
    observations.map(o => JSON.stringify(o)).join(",\n") + "\n]}\n");
}

if (action === "probe") {
  for (const trial of trials) {
    const row = await invoke<Observation>(trial + "/0");
    console.log(row);
    checkRpc(row);
    if ([row.ms, ...(row.repeat ? [row.repeat] : [])].some(v => v.embedded === null || v.upstash === null)) {
      throw new Error("Probe failed");
    }
  }
} else if (action === "first" || action === "overlap") {
  if (regional || region !== "us-east-1") throw new Error("Use a shared object in Ashburn");
  const ready = await invoke("ready");
  const before = await invoke<Placement>("locate");
  checkPlacement(before, region, name, ready.placement, false);
  const cases = firstTrials[action];
  for (const variant of cases) console.log(await invoke("first/" + variant + "/0"));
  const started = new Date().toISOString();
  const observations: FirstRow[] = [];
  let next = 0;
  await Promise.all(Array.from({ length: lanes }, async () => {
    while (next < samples * cases.length) {
      const n = next++;
      const i = Math.floor(n / cases.length);
      const variant = cases[(n + i) % cases.length]!;
      const row = await invoke<FirstRow>(`first/${variant}/${i}`);
      if (row.index !== i || row.variant !== variant || row.placement !== ready.placement || row.name !== name) {
        throw new Error("Unexpected first GET observation");
      }
      observations[n] = row;
    }
  }));
  const finished = new Date().toISOString();
  const location = { before, after: await invoke<Placement>("locate") };
  const header = { started, finished, lanes, location };
  console.log(summarizeFirst(action, { ...header, observations }));
  await writeSamples(`bench/results/duel-${action}.json`, header, observations);
} else if (action !== "run") {
  console.log(await invoke(action));
} else {
  const ready = await invoke("ready");
  const before = await invoke<Placement>("locate");
  checkPlacement(before, region, name, ready.placement, regional);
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
        const row = await invoke<Observation>(trial + "/" + index);
        if (row.placement !== ready.placement || row.trial !== trial || row.index !== index || row.name !== name) {
          throw new Error("Unexpected sample");
        }
        checkRpc(row);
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
  const location = { before, after: await invoke<Placement>("locate") };
  const header = { region, started, finished, lanes, missed, location };
  const path = `bench/results/duel-fast-${regional ? "regional-" : ""}${region}.json`;
  console.log({ ...header, placement: ready.placement, invocations: observations.length, failed });
  checkPlacement(location.after, region, name, ready.placement, regional);
  if (missed.length || failed) throw new Error("Incomplete run");
  checkFastWrites(location);
  await writeSamples(path, header, observations);
}
