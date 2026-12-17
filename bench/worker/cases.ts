export const routes = ["upstash", "radish", "socket", "binding"] as const;
export type Route = typeof routes[number];
export const operations = ["first", "get", "get4k", "pipeline", "pipeline4k", "setEx"] as const;
export type Operation = typeof operations[number];
export type Times = Record<Operation, number | null>;
export type Sample = {
  index: number;
  ingress: string;
  ms: Record<Route, Times>;
};
export type Observation = Sample & { target: string; placement: string | null };
export type Pair = Omit<Observation, "ms"> & {
  op: "first" | "pipeline4k";
  upstash: number | null;
  radish: number | null;
};

export function fixtures(prefix: string, bytes: number) {
  return Array.from({ length: 8 }, (_, i) => {
    const key = `${prefix}:${bytes}:${i}`;
    let seed = 1 + i + bytes;
    const value = Array.from({ length: bytes }, () => {
      seed = Math.imul(1664525, seed) + 1013904223;
      return "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-_"[seed >>> 26];
    }).join("");
    return { key, value };
  });
}
