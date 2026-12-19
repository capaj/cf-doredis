export const trials = [
  "get", "raw", "sync", "direct", "set", "ttl", "refresh", "keep", "duplicate", "nx", "limit",
  "sequential", "automatic", "multi",
] as const;
export type Trial = typeof trials[number];
export const rounds = 70;
export const cachePairs = 64;
export const width = 8;
export type Sample = {
  ms: number;
  syncMs?: number;
  reads: number;
  writes: number;
  schedules: number;
  batches: number;
};
export type Row = Record<Trial, Sample>;
