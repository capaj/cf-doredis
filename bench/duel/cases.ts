export const regions = ["us-east-1", "eu-central-1"] as const;
export type Region = typeof regions[number];
export const trials = ["get", "get1k", "get4k", "batch", "set", "auto", "chain"] as const;
export const firstTrials = {
  first: ["sdk", "combined", "direct", "fetch", "echo"],
  overlap: ["lazy0", "early0", "lazy5", "early5", "lazy10", "early10"],
} as const;
export type FirstTrial = typeof firstTrials[keyof typeof firstTrials][number];
export type Trial = typeof trials[number];
export const operations = [...trials, "repeat"] as const;
export type Operation = typeof operations[number];
export const samples = 128;
export const lanes = 4;
export const pair = (index: number, trial: Trial) =>
  (index + trials.indexOf(trial)) % 2 === 0 ? ["embedded", "upstash"] as const : ["upstash", "embedded"] as const;
export type Timing = { embedded: number | null; upstash: number | null };
export type Row = {
  index: number;
  name: string;
  trial: Trial;
  ms: Timing;
  repeat?: Timing;
  ingress: string;
  region: Region;
};
export type Observation = Row & {
  placement: string;
  rpc: { connections: number; messages: number; commands: number };
  autoPipelines?: number;
};
type Codes = { trace: string | null; cf: string | null; fastWrites?: number };
export type Location = {
  region: Region; name: string; ingress: string; placement: string; worker: Codes; object: Codes;
};
export function checkLocation(check: Location, region: Region, name: string, placement: string, objectColo = placement.split("-")[1]) {
  const colo = placement.split("-")[1];
  if (!colo?.match(/^[A-Z]{3}$/) || !objectColo || check.region !== region || check.name !== name ||
    check.placement !== placement || check.worker.cf !== colo || check.worker.trace !== colo ||
    check.object.cf !== objectColo || check.object.trace !== objectColo) throw new Error("Location mismatch");
}

export const colos = { "us-east-1": "IAD", "eu-central-1": "FRA" } as const;

export function memberRegions(info: string) {
  const fields = new Map(info.split(/\r?\n/).map(line => line.split(":", 2) as [string, string]));
  const region = (value: string) => {
    const match = /^([a-z]{2}-[a-z]+-\d+)(?:-|$)/.exec(value);
    if (!match) throw new Error("Missing Upstash region");
    return match[1]!;
  };
  return {
    local: region(fields.get("local_member") ?? ""),
    primary: region(fields.get("primary_member") ?? ""),
    members: (fields.get("all_members") ?? "").split(",").map(region),
  };
}
export type Placement = Location & { upstash: ReturnType<typeof memberRegions> };
export function checkFastWrites({ before, after }: Run["location"]) {
  const start = before.object.fastWrites;
  const end = after.object.fastWrites;
  if (start === undefined || end === undefined || end - start !== samples) {
    throw new Error("Expected one fast write per SET trial");
  }
}
export function checkPlacement(check: Placement, region: Region, name: string, placement: string, regional: boolean) {
  checkLocation(check, region, name, placement, regional ? colos[region] : "IAD");
  if (placement.split("-")[1] !== colos[region]) throw new Error("Wrong Worker location");
  const { local, primary, members } = check.upstash;
  if (!members.length || [local, primary, ...members].some(r => r !== "us-east-1")) throw new Error("Unexpected Upstash region");
}
export function checkRpc(row: Observation) {
  if (row.trial === "auto" && row.autoPipelines !== 1) throw new Error("Unexpected Upstash pipeline count");
  const batch = row.trial === "batch" || row.trial === "auto";
  const messages = row.trial === "get" ? 2 : row.trial === "chain" ? 3 : 1;
  if (row.rpc.connections !== 1 || row.rpc.messages !== messages || row.rpc.commands !== (batch ? 8 : messages)) {
    throw new Error("Unexpected RPC counters");
  }
}
export type Run = {
  started: string;
  finished: string;
  region: Region;
  lanes: number;
  location: { before: Placement; after: Placement };
  missed: { index: number; trial: Trial; error: string }[];
  observations: Observation[];
};
