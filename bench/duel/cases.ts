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
  trial: Trial;
  ms: Timing;
  repeat?: Timing;
  ingress: string;
  region: Region;
};
export type Observation = Row & { placement: string };
export type Run = {
  started: string;
  finished: string;
  region: Region;
  lanes: number;
  missed: { index: number; trial: Trial; error: string }[];
  observations: Observation[];
};
