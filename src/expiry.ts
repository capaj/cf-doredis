import type { Store } from "./store.js";

export const GC_BATCH = 128;
export const GC_RESOLUTION_MS = 1000;
export const MAX_DEADLINE_MS = 8_640_000_000_000_000n;

interface AlarmStorage {
  getAlarm(): Promise<number | null>;
  setAlarm(time: number): Promise<void>;
}

export class Expiry {
  #scheduled: number | null = null;
  #recovery: number | null = null;

  constructor(
    private readonly store: Store,
    private readonly storage: AlarmStorage,
    private readonly meter?: { setAlarms: number },
  ) {}

  async load() {
    this.#scheduled = await this.storage.getAlarm();
    this.#recovery = this.store.nextExpiry();
  }

  flush() {
    const next = this.store.takeExpiry();
    const recovery = this.#recovery;
    this.#recovery = null;
    return this.#arm(next === null ? recovery : Math.min(next, recovery ?? next));
  }

  fired() {
    this.#scheduled = null;
    this.#recovery = null;
    this.store.takeExpiry();
    return this.#arm(this.store.nextExpiry());
  }

  #arm(at: number | null) {
    if (at === null) return;
    const time = Math.ceil(at / GC_RESOLUTION_MS) * GC_RESOLUTION_MS;
    if (this.#scheduled !== null && this.#scheduled <= time) return;
    this.#scheduled = time;
    if (this.meter) this.meter.setAlarms++;
    return this.storage.setAlarm(time).catch((cause) => {
      this.#scheduled = null;
      this.#recovery = this.store.nextExpiry();
      throw cause;
    });
  }
}
