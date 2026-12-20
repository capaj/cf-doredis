import { byteKey } from "./store.js";
import { array, bulk, error, integer, type Reply } from "./types.js";

const MAX_KEYS = 1024;
const MAX_WAITERS = 1024;
const MAX_KEY_LENGTH = 4096;

type Lease = {
  token: string;
  until: number;
  waiters: Set<() => void>;
};

export class CacheFills {
  readonly #leases = new Map<string, Lease>();
  #waiting = 0;
  readonly #invalidated = new Set<string>();

  get size() { return this.#leases.size }

  has(key: Uint8Array) {
    return this.size > 0 && key.length <= MAX_KEY_LENGTH && this.#leases.has(byteKey(key));
  }

  claim(key: Uint8Array, now: number, ms: number): Reply {
    if (key.length > MAX_KEY_LENGTH) return error("ERR cache fill key exceeds 4096 bytes");
    const id = byteKey(key);
    const current = this.#leases.get(id);
    if (current && current.until > now) return array([integer(2), integer(current.until - now)]);
    if (current) this.#remove(id);
    if (this.size >= MAX_KEYS) {
      for (const [k, lease] of this.#leases) if (lease.until <= now) this.#remove(k);
      if (this.size >= MAX_KEYS) return error("ERR too many active cache fills");
    }
    const token = crypto.randomUUID();
    this.#leases.set(id, { token, until: now + ms, waiters: new Set() });
    return array([integer(1), bulk(token)]);
  }

  owns(key: Uint8Array, token: Uint8Array, now: number): boolean {
    if (key.length > MAX_KEY_LENGTH || token.length !== 36) return false;
    const lease = this.#leases.get(byteKey(key));
    return !!lease && lease.until > now && lease.token === byteKey(token);
  }

  wait(key: Uint8Array, ms: number): Promise<void> {
    const lease = this.#leases.get(byteKey(key));
    if (!lease) return Promise.resolve();
    if (this.#waiting >= MAX_WAITERS) throw new Error("Too many cache waiters");
    return new Promise<void>((resolve) => {
      const wake = () => {
        if (!lease.waiters.delete(wake)) return;
        this.#waiting--;
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(wake, ms);
      this.#waiting++;
      lease.waiters.add(wake);
    });
  }

  invalidate(keys: readonly Uint8Array[] | null) {
    if (keys === null) {
      for (const id of this.#leases.keys()) this.#invalidated.add(id);
    } else {
      for (const key of keys) {
        if (key.length > MAX_KEY_LENGTH) continue;
        const id = byteKey(key);
        if (this.#leases.has(id)) this.#invalidated.add(id);
      }
    }
  }

  finish(committed: boolean) {
    if (committed) for (const id of this.#invalidated) this.#remove(id);
    this.#invalidated.clear();
  }

  #remove(id: string) {
    const lease = this.#leases.get(id);
    this.#leases.delete(id);
    if (lease) for (const wake of lease.waiters) wake();
  }
}
