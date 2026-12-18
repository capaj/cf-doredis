export const regions = ["us-east-1", "eu-central-1"] as const;
export type Region = typeof regions[number];
export const trials = ["get", "get1k", "get4k", "batch", "set", "rpc", "chain"] as const;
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
  name?: string;
  trial: Trial;
  ms: Timing;
  repeat?: Timing;
  ingress: string;
  region: Region;
};
export type Observation = Row & { placement: string };
type Codes = { trace: string | null; cf: string | null };
export type Location = {
  region: Region; name: string; ingress: string; placement: string; worker: Codes; object: Codes;
};
export function checkLocation(check: Location, region: Region, name: string, placement: string) {
  const colo = placement.split("-")[1];
  if (!colo?.match(/^[A-Z]{3}$/) || check.region !== region || check.name !== name ||
    check.placement !== placement || check.worker.cf !== colo || check.worker.trace !== colo ||
    check.object.cf !== colo || check.object.trace !== colo) throw new Error("Location mismatch");
}
export type Run = {
  started: string;
  finished: string;
  region: Region;
  lanes: number;
  location?: { before: Location; after: Location };
  missed: { index: number; trial: Trial; error: string }[];
  observations: Observation[];
};
