export const trials = ["fast", "fresh", "sdk", "switch", "sql", "confirmed", "unconfirmed", "wrapped", "sync", "mixed",
  "fastDenied", "sqlDenied", "kvDenied"] as const;
export type Trial = typeof trials[number];
export const rounds = 64;
export const bursts = 8;
export const concurrency = 32;
export const quota = 8;
export type Sample = { ms: number; syncMs: number; used: number; reset: number };
export type Row = Record<Trial, Sample>;
export type Burst = { remaining: number[]; denied: number; used: number; reset: number };
