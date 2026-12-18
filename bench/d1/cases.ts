import type { Location, Region } from "../duel/cases";

export const trials = ["get", "get1k", "get4k", "batch", "rpc", "primary", "set", "shared"] as const;
export type Trial = typeof trials[number];
export type Op = Trial | "repeat" | "after";
export const plan = (region: Region) => trials.filter(t => t !== "shared" || region === "eu-central-1");
export const d1First = (trial: Trial, index: number) => (trials.indexOf(trial) + index) % 2 === 0;
export const expected = { "us-east-1": "IAD", "eu-central-1": "FRA" };

export type Route = {
  region: string;
  primary: boolean;
  colo: string | null;
  reads: number;
  writes: number;
  attempts: number | null;
  sqlMs: number;
};
export type Timing = { embedded: number; d1: number; route: Route };
export type Row = {
  region: Region; name: string; ingress: string; trial: Trial; index: number;
  d1First: boolean; timing: Timing; next?: Timing;
};
export type Check = Location & { us?: { name: string; object: Location["object"] } };
export type Run = {
  started: string; finished: string; region: Region; lanes: number;
  before: Check; after: Check;
  missed: { trial: Trial; index: number; error: string }[];
  observations: (Row & { placement: string })[];
};
