import type { Store } from "./store.js";

export const GC_BATCH = 128;
export const GC_RESOLUTION_MS = 1000;
export const MAX_DEADLINE_MS = 8_640_000_000_000_000n;
export const alarmTime = (at: number) => Math.ceil(at / GC_RESOLUTION_MS) * GC_RESOLUTION_MS;

interface AlarmStorage {
  getAlarm(): Promise<number | null>;
  setAlarm(time: number, options?: { allowUnconfirmed: boolean }): Promise<void>;
  deleteAlarm(options?: { allowUnconfirmed: boolean }): Promise<void>;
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
    const unconfirmed = this.store.unconfirmedExpiry;
    const next = this.store.takeExpiry();
    const recovery = this.#recovery;
    this.#recovery = null;
    const pending = this.store.fastStrings?.drain();
    const at = next === null ? recovery : Math.min(next, recovery ?? next);
    const alarm = this.#arm(at, unconfirmed && recovery === null);
    if (pending) return Promise.all([pending, alarm]).then(() => {});
    return alarm;
  }

  async fired() {
    this.#scheduled = null;
    this.#recovery = null;
    this.store.takeExpiry();
    const next = this.store.nextExpiry();
    // Without a next alarm, Cloudflare clears this one with a write that holds replies.
    const alarm = next === null ? this.storage.deleteAlarm({ allowUnconfirmed: true }) : this.#arm(next, true);
    await Promise.all([this.store.fastStrings?.drain(), alarm]);
  }

  #arm(at: number | null, allowUnconfirmed = false) {
    if (at === null) return;
    const time = alarmTime(at);
    if (this.#scheduled !== null && this.#scheduled <= time) return;
    this.#scheduled = time;
    if (this.meter) this.meter.setAlarms++;
    return this.storage.setAlarm(time, { allowUnconfirmed }).catch((cause) => {
      this.#scheduled = null;
      this.#recovery = this.store.nextExpiry();
      throw cause;
    });
  }
}
