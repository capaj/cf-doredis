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

export const cacheTrials = ["value", "valueStrict", "loader", "loaderStrict", "hit", "hitStrict"] as const;
export type CacheTrial = typeof cacheTrials[number];
export type CacheRow = Record<CacheTrial, {ms: number; syncMs: number; reset: number; calls: number}>;

export const stringTrials = ["set", "setStrict", "ttl", "ttlStrict", "incr", "incrStrict"] as const;
export type StringTrial = typeof stringTrials[number];
export type StringRow = Record<StringTrial, {ms: number; syncMs: number; reset: number | null; count: number | null}>;
export type Increments = { replies: number[]; stored: number };
