import type { Meter } from "./meter.js";
import { keyHash } from "./meta.js";

// Preserve the original counter keys so a cache fill can never shadow a live limit.
const PREFIX = "cf-doredis:limit:v1:";
const DATA = PREFIX + "k:";
const PACK = PREFIX + "p:";
const EXPIRY = PREFIX + "t:";
const WIDTH = 16;
const MAX_KEY_BYTES = 1500;

type Storage = {
  kv: SyncKvStorage;
  put(entries: Record<string, unknown>, options: {allowUnconfirmed: true}): Promise<void>;
  delete(keys: string[], options: {allowUnconfirmed: true}): Promise<number>;
  sync(): Promise<void>;
};
type Counter = { used: number; reset: number; value?: never; gcAt?: never };
type Bytes = { value: Uint8Array; reset: number | null; used?: never; gcAt?: number };
export type FastValue = Counter | Bytes;
export type FastWrite = "fast" | "replaceSql" | "confirm";
export type StringCheck = { mode: FastWrite; current: Bytes | null };
export type LimitCheck = { mode: "fast" | "replaceSql"; counter?: Counter };
const encode = (key: Uint8Array) => btoa(String.fromCharCode(...key));
const decode = (id: string) => Uint8Array.from(atob(id), c => c.charCodeAt(0));
const marker = (id: string, reset: number) => EXPIRY + String(reset).padStart(WIDTH, "0") + id;
const deadline = (name: string) => Number(name.slice(EXPIRY.length, EXPIRY.length + WIDTH));
const markerTime = (record: FastValue) => record.gcAt ?? record.reset;

// Four strings share one SQLite overflow page. These routing constants are part of the disk format.
const MIN_BITS = 4;
const MAX_BITS = 22;
const CACHE_BITS = 10;
const PACK_KEY_BYTES = 64;
const PACK_MIN = 928;
const PACK_MAX = 1088;
const HINT_BITS = 18;
const hintIndex = (hash: number) => Math.imul(hash, 0x9e3779b9) >>> (32 - HINT_BITS);
type Pack = [id: string, record: FastValue][];
type Slot = { bits: number; name: string; entries: Pack; index: number };
type Changes = Record<string, FastValue | Pack | true>;
const packName = (bits: number, hash: number) => PACK + String(bits).padStart(2, "0") + ":" + (hash & ((1 << bits) - 1));

export class FastStrings {
  #active = true;
  #pending: Promise<unknown>[] = [];
  #confirm = false;
  #maxBits = 0;
  #hints: Uint8Array | undefined;
  #full = new Map<string, string[]>();
  #placement: { id: string; slot: Slot | "direct" | "new" } | undefined;

  constructor(private readonly storage: Storage, private readonly meter?: Meter) {}

  supports(key: Uint8Array) { return key.length <= MAX_KEY_BYTES; }

  #read<T>(name: string) {
    if (this.meter) this.meter.kvReads++;
    return this.storage.kv.get<T>(name);
  }

  #probe(id: string, name: string, bits: number): Slot {
    const entries = this.#read<Pack>(name) ?? [];
    if (bits <= CACHE_BITS && entries.length === 4) this.#full.set(name, entries.map(([member]) => member));
    return { bits, name, entries, index: entries.findIndex(entry => entry[0] === id) };
  }

  get(key: Uint8Array): FastValue | undefined {
    if (!this.#active || !this.supports(key)) return;
    return this.#get(key, encode(key));
  }

  #get(key: Uint8Array, id: string): FastValue | undefined {
    this.#placement = undefined;
    if (!this.#active) return;
    const hash = this.#maxBits && key.length <= PACK_KEY_BYTES ? keyHash(key) : undefined;
    const hint = hash === undefined ? 0 : this.#hints?.[hintIndex(hash)] ?? 0;
    const first = hash !== undefined && hint && hint <= this.#maxBits
      ? this.#probe(id, packName(hint, hash), hint) : undefined;
    if (first && first.index >= 0) {
      this.#placement = { id, slot: first };
      return first.entries[first.index]![1];
    }
    const direct = this.#read<FastValue>(DATA + id);
    if (direct || hash === undefined) {
      this.#placement = { id, slot: direct ? "direct" : "new" };
      return direct;
    }

    // Deletions can leave holes. Check every possible level before reusing a free slot.
    let room: Slot | undefined;
    for (let bits = this.#maxBits; bits >= MIN_BITS; bits--) {
      const name = packName(bits, hash);
      const full = this.#full.get(name);
      if (full && !full.includes(id)) continue;
      const slot = first?.bits === bits ? first : this.#probe(id, name, bits);
      if (slot.index >= 0) {
        this.#placement = { id, slot };
        this.#remember(hash, bits);
        return slot.entries[slot.index]![1];
      }
      if (slot.entries.length < 4) room = slot;
    }
    this.#placement = { id, slot: room ?? (this.#maxBits === MAX_BITS ? "direct" : "new") };
  }

  #remember(hash: number, bits: number) {
    (this.#hints ??= new Uint8Array(1 << HINT_BITS))[hintIndex(hash)] = bits;
  }

  #editValue(key: Uint8Array, id: string, value: FastValue | undefined, puts: Changes, deletes: string[]) {
    const length = value?.value?.length ?? 0;
    const eligible = key.length <= PACK_KEY_BYTES && length >= PACK_MIN && length <= PACK_MAX;
    if (this.#active && (this.#maxBits || eligible) && this.#placement?.id !== id && key.length <= PACK_KEY_BYTES) {
      this.#get(key, id);
    }
    let slot = this.#placement?.id === id ? this.#placement.slot : "new";
    if (eligible && slot === "new") {
      const bits = this.#maxBits ? this.#maxBits + 1 : MIN_BITS;
      slot = {bits, name: packName(bits, keyHash(key)), entries: [], index: -1};
    }
    this.#placement = undefined;
    if (typeof slot !== "string" && (slot.index >= 0 || eligible)) {
      this.#full.delete(slot.name);
      const entries = slot.entries.slice();
      if (slot.index >= 0) entries.splice(slot.index, 1);
      if (value && length <= PACK_MAX) {
        entries.push([id, value]);
        this.#maxBits = Math.max(this.#maxBits, slot.bits);
        this.#remember(keyHash(key), slot.bits);
        puts[slot.name] = entries;
        return;
      }
      if (entries.length) puts[slot.name] = entries;
      else deletes.push(slot.name);
      if (this.#hints) this.#hints[hintIndex(keyHash(key))] = 0;
      if (!value) return;
    }
    if (value) puts[DATA + id] = value;
    else deletes.push(DATA + id);
  }

  #write(key: Uint8Array, value: FastValue | undefined, fast: boolean, previous?: FastValue) {
    const id = encode(key);
    const puts: Changes = {};
    const deletes: string[] = [];
    this.#editValue(key, id, value, puts, deletes);
    const before = previous ? markerTime(previous) : null;
    const after = value ? markerTime(value) : null;
    if (before !== after && after !== null) puts[marker(id, after)] = true;
    if (before !== after && before !== null) deletes.push(marker(id, before));
    if (value) this.#active = true;
    const names = Object.keys(puts);
    if (fast) {
      if (names.length) this.#pending.push(this.storage.put(puts, { allowUnconfirmed: true }));
      if (deletes.length) this.#discard(deletes);
    } else {
      for (const name of names) this.storage.kv.put(name, puts[name]);
      for (const name of deletes) this.#delete(name);
    }
    if (this.meter) this.meter.kvWrites += names.length;
  }

  put(key: Uint8Array, value: FastValue, mode: FastWrite, previous?: FastValue) {
    this.#write(key, value, mode === "fast", previous);
  }

  remove(key: Uint8Array, value: FastValue, fast = false) {
    this.#write(key, undefined, fast, value);
  }

  confirmOnFlush() { this.#confirm = true; }

  drain() {
    const pending = this.#pending;
    if (this.#confirm) pending.push(this.storage.sync());
    if (!pending.length) return;
    this.#confirm = false;
    this.#pending = [];
    return Promise.all(pending);
  }

  #delete(name: string) {
    if (this.storage.kv.delete(name) && this.meter) this.meter.kvWrites++;
  }

  #discard(names: string[]) {
    this.#pending.push(this.storage.delete(names, { allowUnconfirmed: true }));
    if (this.meter) this.meter.kvWrites += names.length;
  }

  *entries(after?: string, limit = Infinity) {
    if (!this.#active) return;
    const packed = after?.startsWith(PACK);
    if (!packed) {
      const options: SyncKvListOptions = { prefix: DATA };
      if (after !== undefined) options.startAfter = after;
      if (Number.isFinite(limit)) options.limit = limit;
      for (const [position, value] of this.storage.kv.list<FastValue>(options)) {
        if (this.meter) this.meter.kvReads++;
        yield { position, key: decode(position.slice(DATA.length)), type: "string", expire_at: value.reset };
        if (--limit === 0) return;
      }
    }
    if (!this.#maxBits) return;
    const options: SyncKvListOptions = { prefix: PACK };
    if (packed) options.start = after!.split("!")[0]!;
    if (Number.isFinite(limit)) options.limit = Math.min(limit + 1, 0x7fffffff);
    for (const [name, entries] of this.storage.kv.list<Pack>(options)) {
      if (this.meter) this.meter.kvReads++;
      for (const [id, value] of entries.slice().sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) {
        const position = name + "!" + id;
        if (after && position <= after) continue;
        yield {position, key: decode(id), type: "string", expire_at: value.reset};
        if (--limit === 0) return;
      }
    }
  }

  isCursor(value: unknown): value is string {
    return typeof value === "string" && (value.startsWith(DATA) || value.startsWith(PACK));
  }

  nextExpiry() {
    this.#placement = undefined;
    this.#full.clear();
    this.#maxBits = 0;
    for (const [name] of this.storage.kv.list({ prefix: PACK, reverse: true, limit: 1 })) {
      if (this.meter) this.meter.kvReads++;
      this.#maxBits = Number(name.slice(PACK.length, PACK.length + 2));
    }
    for (const [name] of this.storage.kv.list({ prefix: EXPIRY, limit: 1 })) {
      if (this.meter) this.meter.kvReads++;
      this.#active = true;
      return deadline(name);
    }
    this.#active = !!this.#maxBits;
    if (this.#active) return null;
    for (const _ of this.storage.kv.list({ prefix: DATA, limit: 1 })) {
      if (this.meter) this.meter.kvReads++;
      this.#active = true;
    }
    return null;
  }

  sweep(now: number, limit: number) {
    if (!this.#active || !limit) return 0;
    const due: string[] = [];
    for (const [name] of this.storage.kv.list({ prefix: EXPIRY, limit: Math.min(limit, 0x7fffffff) })) {
      if (this.meter) this.meter.kvReads++;
      if (deadline(name) > now) break;
      due.push(name);
    }
    for (const name of due) {
      const id = name.slice(EXPIRY.length + WIDTH);
      const key = decode(id);
      const current = this.#get(key, id);
      if (current && markerTime(current) === deadline(name)) this.remove(key, current, true);
      else this.#discard([name]);
    }
    return due.length;
  }

  clear() {
    this.#placement = undefined;
    this.#full.clear();
    this.#maxBits = 0;
    this.#hints = undefined;
    while (this.#active) {
      const keys = Array.from(this.storage.kv.list({ prefix: PREFIX, limit: 128 }), ([key]) => key);
      if (this.meter) this.meter.kvReads += keys.length;
      for (const key of keys) this.#delete(key);
      if (keys.length < 128) this.#active = false;
    }
  }
}
