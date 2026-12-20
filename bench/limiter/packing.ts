import { Redis } from "../../sdk/index";
import type { LimiterDB } from "./app";

export const layouts = ["fast", "strict", "cache"] as const;
export type Layout = typeof layouts[number];
export const keys = 1024;
const batch = 64;
export const packingKey = (i: number) => "cache:item:" + String(i).padStart(6, "0");

export function payload(i: number, cache: boolean) {
  if (cache) return new TextEncoder().encode(packingKey(i).padEnd(1024, "."));
  let x = i + 1;
  return Uint8Array.from({length: 1024}, () => {
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    return x & 255;
  });
}

export async function measurePacking(stub: DurableObjectStub<LimiterDB>, layout: Layout) {
  using db = Redis.fromBinding(stub);
  const object = await stub.locate();
  const cache = layout === "cache";
  const strict = layout === "strict";
  const empty = await stub.footprint();
  const samples = {} as Record<"insert" | "overwrite" | "get", typeof empty>;
  for (const phase of ["insert", "overwrite", "get"] as const) {
    for (let i = 0; i < keys; i += batch) {
      const p = db.pipeline();
      for (let j = i; j < i + batch; j++) {
        const key = packingKey(j);
        if (phase === "get") p.getBuffer(key);
        else if (cache && phase === "insert") p.getOrSet(key, payload(j, true), {px: 900000, binary: true});
        else p.set(key, payload(j + (phase === "insert" ? 0 : keys), cache), {strict, keepTtl: cache});
      }
      const replies = await p.exec();
      if (replies.length !== batch) throw new Error("Missing replies");
      replies.forEach((v, j) => {
        if (phase === "get" || (phase === "insert" && cache)) {
          const expected = payload(i + j + (phase === "get" ? keys : 0), cache);
          if (!(v instanceof Uint8Array) || v.length !== expected.length || v.some((b, n) => b !== expected[n])) {
            throw new Error("Byte mismatch");
          }
        } else if (v !== "OK") throw new Error("Failed SET");
      });
    }
    samples[phase] = await stub.footprint();
  }
  const cold = strict ? null : await stub.coldReads(cache);
  if (await db.dbsize() !== keys) throw new Error("Wrong key count");
  return {layout, object, keys, empty, ...samples, cold};
}
