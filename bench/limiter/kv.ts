import { rateLimitArgs, type RateLimitOptions, type RateLimitResult } from "../../sdk/native";

export type Counter = { used: number; reset: number };

type Storage = {
  kv: { get(key: string): Counter | undefined };
  put(key: string, value: Counter, options: {allowUnconfirmed: boolean}): Promise<void>;
};

export async function checkWindow(
  storage: Storage, key: string, options: RateLimitOptions, allowUnconfirmed: boolean,
): Promise<RateLimitResult> {
  rateLimitArgs(key, options);
  const { limit, windowMs, cost = 1 } = options;
  const now = Date.now();
  const saved = storage.kv.get(key);
  const { used, reset } = saved && saved.reset > now ? saved : { used: 0, reset: now + windowMs };
  const remaining = Math.max(0, limit - used);
  if (remaining < cost) return { success: false, limit, remaining, reset };
  await storage.put(key, { used: used + cost, reset }, { allowUnconfirmed });
  return { success: true, limit, remaining: remaining - cost, reset };
}
