import {
  COUNTER_SCAN_CURSOR_ID,
  DATA_TABLES,
  TABLE_INTERNAL_COUNTERS,
  TABLE_META,
  TABLE_SCAN_CURSOR,
  TABLE_STRING,
  TYPE_TABLE,
  applySchema,
  type MetaLayout,
  type SqlBinding,
  type SqlRow,
  type SqlRowShape,
  type SqlStorage,
  type SqlValue,
} from "./schema.js";
import { GLOB_PATTERN_TOO_LONG, WRONGTYPE, fail } from "./errors.js";
import { alarmTime } from "./expiry.js";
import { MetaTable, type MetaRow, type Position } from "./meta.js";
import type { FastStrings, FastValue, LimitCheck, FastWrite, StringCheck } from "./fast-strings.js";
import { type KeyType, encodeUtf8 } from "./types.js";

const ABANDONED_CURSOR_AFTER_MS = 60_000;

const CURSOR_EXHAUSTED = 0;

const DATABASE_SIZE_UNAVAILABLE = 0;

const PAYLOAD_COLUMNS: Readonly<Record<Exclude<KeyType, "none">, string>> = {
  string: "val",
  hash: "field, val",
  set: "member",
  list: "seq, val",
  zset: "member, score",
};

const valueTableOf = (type: string): string | undefined =>
  (TYPE_TABLE as Readonly<Record<string, string | undefined>>)[type];

export const asBytes = (value: SqlValue | Uint8Array): Uint8Array => {
  if (value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (ArrayBuffer.isView(value)) {
    return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  }
  throw new TypeError(`expected a BLOB column, got ${typeof value}`);
};

export const byteKey = (bytes: Uint8Array): string => {
  const CHUNK = 0x8000;
  let out = "";
  for (let i = 0; i < bytes.length; i += CHUNK) {
    out += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
  }
  return out;
};

const deadlineReached = (expireAt: number | null, nowMs: number): expireAt is number =>
  expireAt !== null && expireAt <= nowMs;

const GLOB_STAR = 0x2a;
const GLOB_HYPHEN = 0x2d;
const GLOB_QUESTION = 0x3f;
const GLOB_OPEN_CLASS = 0x5b;
const GLOB_ESCAPE = 0x5c;
const GLOB_CLOSE_CLASS = 0x5d;
const GLOB_NEGATE = 0x5e;

const RANGE_WIDTH = 3;
const ESCAPE_WIDTH = 2;
const NO_RESTART = -1;

export const MAX_GLOB_PATTERN_BYTES = 1024;

const ensureMatchable = (pattern: Uint8Array): Uint8Array => {
  if (pattern.length > MAX_GLOB_PATTERN_BYTES) fail(GLOB_PATTERN_TOO_LONG);
  return pattern;
};

interface ClassMatch {
  matched: boolean;
  next: number;
}

const matchClass = (pattern: Uint8Array, openBracket: number, subject: number): ClassMatch => {
  let i = openBracket + 1;
  const negated = pattern[i] === GLOB_NEGATE;
  if (negated) i += 1;

  let matched = false;
  for (;;) {
    const remaining = pattern.length - i;
    if (remaining === 0) break;

    const byte = pattern[i]!;
    if (byte === GLOB_ESCAPE && remaining >= ESCAPE_WIDTH) {
      i += 1;
      if (pattern[i] === subject) matched = true;
    } else if (byte === GLOB_CLOSE_CLASS) {
      return { matched: matched !== negated, next: i + 1 };
    } else if (remaining >= RANGE_WIDTH && pattern[i + 1] === GLOB_HYPHEN) {
      const other = pattern[i + 2]!;
      const low = byte <= other ? byte : other;
      const high = byte <= other ? other : byte;
      if (subject >= low && subject <= high) matched = true;
      i += 2;
    } else if (byte === subject) {
      matched = true;
    }
    i += 1;
  }

  return { matched: matched !== negated, next: pattern.length };
};

export const matchGlob = (pattern: Uint8Array, subject: Uint8Array): boolean => {
  ensureMatchable(pattern);

  let p = 0;
  let s = 0;
  let restartPattern = NO_RESTART;
  let restartSubject = 0;

  while (s < subject.length) {
    const byte = p < pattern.length ? pattern[p]! : NO_RESTART;

    if (byte === GLOB_STAR) {
      restartPattern = p;
      restartSubject = s;
      p += 1;
      continue;
    }
    if (byte === GLOB_QUESTION) {
      p += 1;
      s += 1;
      continue;
    }
    if (byte === GLOB_OPEN_CLASS) {
      const klass = matchClass(pattern, p, subject[s]!);
      if (klass.matched) {
        p = klass.next;
        s += 1;
        continue;
      }
    } else if (byte === GLOB_ESCAPE && p + 1 < pattern.length) {
      if (pattern[p + 1] === subject[s]) {
        p += ESCAPE_WIDTH;
        s += 1;
        continue;
      }
    } else if (byte === subject[s]) {
      p += 1;
      s += 1;
      continue;
    }

    if (restartPattern === NO_RESTART) return false;
    restartSubject += 1;
    s = restartSubject;
    p = restartPattern + 1;
  }

  while (p < pattern.length && pattern[p] === GLOB_STAR) p += 1;
  return p === pattern.length;
};

const patternBytes = (pattern: string | Uint8Array): Uint8Array =>
  typeof pattern === "string" ? encodeUtf8(pattern) : pattern;

const UNUSED_REGEXP_SOURCE = "(?:)";

class ByteGlobRegExp extends RegExp {
  readonly #pattern: Uint8Array;

  constructor(pattern: string) {
    super(UNUSED_REGEXP_SOURCE);
    this.#pattern = ensureMatchable(encodeUtf8(pattern));
  }

  override test(subject: string): boolean {
    return matchGlob(this.#pattern, encodeUtf8(subject));
  }
}

export const globToRegExp = (pattern: string): RegExp => new ByteGlobRegExp(pattern);

const NO_MEMOIZED_EPOCH = Number.NaN;

const KEY_IS_ABSENT = null;

type StoredMeta = MetaRow & { kv?: FastValue };
const fastMeta = (kv: FastValue): StoredMeta => ({ type: "string", expire_at: kv.reset, kv });
const fastBytes = (kv: FastValue) => kv.value ?? encodeUtf8(String(kv.used));
const withDeadline = (kv: FastValue, reset: number | null): FastValue =>
  reset === null ? { value: fastBytes(kv), reset }
    : kv.value ? { value: kv.value, reset, gcAt: alarmTime(reset) }
    : { used: kv.used, reset };

interface KeyPageRow extends MetaRow {
  key: SqlValue | Uint8Array;
  position?: string;
}

interface CountRow {
  n: number;
}

export interface ScanPage {
  cursor: number;
  keys: Uint8Array[];
}

export const SCAN_CURSOR_EXPIRED = null;

export class Store {
  readonly sql: SqlStorage;
  readonly meta: MetaTable;
  readonly #clock: () => number;
  #memoizedKey: Uint8Array | null = null;
  #memoizedRow: StoredMeta | typeof KEY_IS_ABSENT = KEY_IS_ABSENT;
  #memoizedPosition: Position | undefined;
  #memoizedAt = NO_MEMOIZED_EPOCH;

  #pendingExpiry: number | null = null;
  #unconfirmedExpiry = false;
  #unconfirmed = false;
  #reading = false;
  #commandTime: number | undefined;

  readonly tiered: boolean = false;
  protected readonly stringColumn: string = "val";

  constructor(sql: SqlStorage, clock: () => number = Date.now, initial?: MetaLayout, readonly fastStrings?: FastStrings) {
    this.sql = sql;
    this.#clock = clock;
    this.meta = new MetaTable(sql, this.initialize(sql, initial));
  }

  protected initialize(sql: SqlStorage, initial?: MetaLayout): MetaLayout {
    return applySchema(sql, initial);
  }

  now(): number {
    return this.#commandTime ?? this.#clock();
  }

  at<T>(time: number, run: () => T): T {
    const previous = this.#commandTime;
    this.#commandTime = time;
    try { return run() } finally {
      this.#commandTime = previous;
      if (this.#memoizedRow?.kv?.value) this.#forgetEveryKey();
    }
  }

  rollback(): void {
    this.#forgetEveryKey();
    this.#pendingExpiry = this.nextExpiry();
    this.#unconfirmedExpiry = false;
  }

  get unconfirmedExpiry() { return this.#unconfirmedExpiry; }

  /** Expiry commands on fast strings reply before confirmation inside this call. */
  unconfirmed<T>(run: () => T): T {
    this.#unconfirmed = true;
    try { return run() } finally { this.#unconfirmed = false }
  }

  /** Commands that only read hide expired keys inside this call. The alarm deletes them. */
  reading<T>(run: () => T): T {
    this.#reading = true;
    try { return run() } finally { this.#reading = false }
  }

  expiresWithoutSql(key: Uint8Array): boolean {
    if (!this.fastStrings) return false;
    const kv = this.fastStrings.get(key);
    const row = kv ? fastMeta(kv) : this.meta.locate(key).row;
    this.#remember(key, row);
    return !!kv || !row;
  }

  takeExpiry(): number | null {
    const at = this.#pendingExpiry;
    this.#pendingExpiry = null;
    this.#unconfirmedExpiry = false;
    return at;
  }

  #schedule(at: number | null, unconfirmed = false): void {
    if (at !== null && (this.#pendingExpiry === null || at < this.#pendingExpiry)) {
      this.#pendingExpiry = at;
      this.#unconfirmedExpiry = unconfirmed;
    }
  }

  #position(key: Uint8Array): Position | undefined {
    if (!this.meta.integer) return undefined;
    if (this.#memoizedKey === key && this.#memoizedAt === this.now() && this.#memoizedPosition) {
      return this.#memoizedPosition;
    }
    return this.meta.locate(key).position;
  }

  transfer(from: Uint8Array, to: Uint8Array, type: Exclude<KeyType, "none">, copy: boolean): void {
    if (type === "string" && this.fastStrings) {
      const source = this.#metaRow(from);
      if (source?.kv) {
        this.putString(to, fastBytes(source.kv), source.expire_at, "none");
        if (!copy) this.drop(from);
        return;
      }
    }
    if (type !== "string") this.transferPayload(from, to, type, copy);
    this.meta.transfer(from, to, this.#position(to), copy);
    this.#forgetEveryKey();
  }

  protected transferPayload(from: Uint8Array, to: Uint8Array, type: Exclude<KeyType, "none">, copy: boolean): void {
    const table = TYPE_TABLE[type];
    const payload = PAYLOAD_COLUMNS[type];
    const query = copy
      ? `INSERT INTO ${table} (key, ${payload}) SELECT ?, ${payload} FROM ${table} WHERE key = ?`
      : `UPDATE ${table} SET key = ? WHERE key = ?`;
    this.sql.exec(query, to, from);
  }

  prepareLimit(key: Uint8Array): LimitCheck | undefined {
    if (!this.fastStrings?.supports(key)) return undefined;
    const counter = this.fastStrings.get(key);
    if (counter) {
      if (deadlineReached(counter.reset, this.now())) return { mode: "fast" };
      return counter.used === undefined ? undefined : { mode: "fast", counter };
    }
    const { row } = this.meta.locate(key);
    if (!row) return { mode: "fast" };
    if (deadlineReached(row.expire_at, this.now())) return { mode: "replaceSql" };
    return undefined;
  }

  prepareString(key: Uint8Array, strict: boolean): StringCheck | undefined {
    if (!this.fastStrings?.supports(key)) return undefined;
    const kv = this.fastStrings.get(key);
    if (kv) {
      const current = deadlineReached(kv.reset, this.now()) ? null :
        kv.value !== undefined ? kv : { value: fastBytes(kv), reset: kv.reset };
      return { mode: strict ? "confirm" : "fast", current };
    }
    if (strict) return undefined;
    const row = this.meta.byKey<MetaRow & {val: SqlValue}>("SELECT type, expire_at, val FROM meta", key).toArray()[0];
    if (!row) return { mode: "fast", current: null };
    if (deadlineReached(row.expire_at, this.now())) return { mode: "replaceSql", current: null };
    if (row.type !== "string") return undefined;
    return { mode: "replaceSql", current: { value: asBytes(row.val), reset: row.expire_at } };
  }

  liveString(key: Uint8Array): (StoredMeta & { val: SqlValue | Uint8Array }) | undefined {
    const remembered = this.#memoizedKey === key && this.#memoizedAt === this.now();
    const kv = remembered ? this.#memoizedRow?.kv : this.fastStrings?.get(key);
    if (!kv) return this.liveRow<{ val: SqlValue }>(key, this.stringColumn + " AS val");
    const meta = fastMeta(kv);
    this.#remember(key, meta);
    if (deadlineReached(kv.reset, this.now())) return undefined;
    return { ...meta, val: fastBytes(kv) };
  }

  putFastString(key: Uint8Array, kv: FastValue, mode: FastWrite, previous?: FastValue) {
    if (mode === "replaceSql") {
      this.drop(key);
      previous = undefined;
    }
    this.fastStrings!.put(key, kv, mode, previous);
    this.#remember(key, fastMeta(kv));
    if (kv.reset !== previous?.reset) this.#schedule(kv.reset, mode === "fast");
  }

  clearForPastDeadline(key: Uint8Array, check: StringCheck) {
    if (!check.current) return;
    if (check.mode !== "fast") return this.drop(key);
    this.fastStrings!.remove(key, check.current, true);
    this.#remember(key, KEY_IS_ABSENT);
  }

  stringLength(key: Uint8Array): number {
    const kv = this.fastStrings && this.#metaRow(key)?.kv;
    if (kv) return fastBytes(kv).length;
    return this.meta.byKey<CountRow>(`SELECT length(${this.stringColumn}) AS n FROM meta`, key).one().n;
  }

  updateString(key: Uint8Array, value: Uint8Array): void {
    const row = this.fastStrings && this.#metaRow(key);
    if (row?.kv) return this.putString(key, value, row.expire_at, "string");
    this.meta.byKey("UPDATE meta SET val = ?", key, value);
  }

  addCardinality(key: Uint8Array, type: KeyType, delta: number): void {
    this.meta.upsert(key, this.#position(key), "type, card", [type, delta], "card = card + excluded.card");
    this.#forgetEveryKey();
  }

  putString(key: Uint8Array, value: Uint8Array, deadline: number | null, previous: KeyType): void {
    const row = previous === "string" ? this.#metaRow(key) : undefined;
    if (row?.kv) {
      this.fastStrings!.remove(key, row.kv);
    } else if (row?.expire_at === deadline) {
      this.meta.replaceValue(key, this.#position(key), value);
      return;
    }
    this.meta.upsert(
      key, this.#position(key), "type, val, expire_at", ["string", value, deadline],
      "type = 'string', val = excluded.val, card = NULL, expire_at = excluded.expire_at",
    );
    if (previous !== "none" && previous !== "string") {
      this.sql.exec(`DELETE FROM ${TYPE_TABLE[previous]} WHERE key = ?`, key);
    }
    this.#remember(key, { type: "string", expire_at: deadline });
    this.#schedule(deadline);
  }

  typeOf(key: Uint8Array): KeyType {
    const nowMs = this.now();
    const row = this.#metaRow(key, nowMs);
    if (row === undefined) return "none";
    if (deadlineReached(row.expire_at, nowMs)) {
      if (!this.#reading) this.#purge(key, row.type, row);
      return "none";
    }
    return row.type as KeyType;
  }

  liveRow<T extends SqlRowShape = SqlRow>(
    key: Uint8Array,
    alsoSelect: string,
    ...alsoSelectBindings: SqlBinding[]
  ): (MetaRow & T) | undefined {
    const nowMs = this.now();
    const row = this.meta
      .byKey<MetaRow & T>(
        `SELECT type, expire_at, ${alsoSelect} FROM ${TABLE_META}`,
        key,
        ...alsoSelectBindings,
      )
      .toArray()[0];

    if (row === undefined) {
      this.#remember(key, KEY_IS_ABSENT, nowMs);
      return undefined;
    }
    if (deadlineReached(row.expire_at, nowMs)) {
      if (this.tiered) this.#purge(key, row.type);
      else this.#forgetEveryKey();
      return undefined;
    }

    this.#remember(key, { type: row.type, expire_at: row.expire_at }, nowMs);
    return row;
  }

  expectType(key: Uint8Array, want: KeyType): boolean {
    const actual = this.typeOf(key);
    if (actual === "none") return false;
    if (actual !== want) fail(WRONGTYPE);
    return true;
  }

  track(key: Uint8Array, type: KeyType): void {
    const previous = this.typeOf(key);
    if (!this.tiered && previous === type) return;
    const deadline = previous === "none" ? null : (this.#metaRow(key)?.expire_at ?? null);
    this.saveType(key, type);
    this.#remember(key, { type, expire_at: deadline });
  }

  protected saveType(key: Uint8Array, type: KeyType): void {
    this.meta.upsert(key, this.#position(key), "type", [type], "type = excluded.type");
  }

  forget(key: Uint8Array): void {
    if (this.#memoizedKey !== null && byteKey(this.#memoizedKey) === byteKey(key)) {
      this.#forgetEveryKey();
    }
  }

  untrack(key: Uint8Array): void {
    this.meta.byKey("DELETE FROM meta", key);
    this.#remember(key, KEY_IS_ABSENT);
  }

  drop(key: Uint8Array): boolean {
    const type = this.typeOf(key);
    if (type === "none") return false;
    this.#purge(key, type, this.#metaRow(key));
    return true;
  }

  databaseBytes(): number {
    return this.sql.databaseSize ?? DATABASE_SIZE_UNAVAILABLE;
  }

  expireAt(key: Uint8Array, atMs: number | null): boolean {
    const type = this.typeOf(key);
    if (type === "none") return false;
    const row = this.#metaRow(key);
    if (deadlineReached(atMs, this.now())) {
      this.#purge(key, type, row);
      return true;
    }
    if (row?.kv) {
      if (this.#unconfirmed && row.expire_at === atMs) return true;
      this.putFastString(key, withDeadline(row.kv, atMs), this.#unconfirmed ? "fast" : "confirm", row.kv);
      return true;
    }
    this.meta.byKey("UPDATE meta SET expire_at = ?", key, atMs);
    this.#remember(key, { type, expire_at: atMs });
    this.#schedule(atMs);
    return true;
  }

  deadlineOf(key: Uint8Array): number | null {
    if (this.typeOf(key) === "none") return null;
    return this.#metaRow(key)?.expire_at ?? null;
  }

  ttlMs(key: Uint8Array): number | null {
    if (this.typeOf(key) === "none") return null;
    const row = this.#metaRow(key);
    if (row === undefined || row.expire_at === null) return null;
    return row.expire_at - this.now();
  }

  persist(key: Uint8Array): boolean {
    const type = this.typeOf(key);
    if (type === "none") return false;
    if (this.#metaRow(key)?.expire_at == null) return false;
    return this.expireAt(key, null);
  }

  nextExpiry(): number | null {
    const at = this.sql
      .exec<{ at: number | null }>(
        `SELECT MIN(expire_at) AS at FROM ${TABLE_META} WHERE expire_at IS NOT NULL`,
      )
      .one().at;
    const next = this.fastStrings?.nextExpiry() ?? null;
    return at === null ? next : Math.min(at, next ?? at);
  }

  sweep(
    nowMs: number = this.now(),
    limit = Number.MAX_SAFE_INTEGER,
    atomically = (run: () => void) => run(),
  ): number {
    const expired: { key: Uint8Array; type: string }[] = [];
    for (const [key, type] of this.sql
      .exec(
        `SELECT key, type FROM ${TABLE_META} WHERE expire_at IS NOT NULL AND expire_at <= ? ORDER BY expire_at LIMIT ?`,
        nowMs, limit,
      )
      .raw()) {
      expired.push({ key: asBytes(key as SqlValue), type: type as string });
    }
    if (expired.length) atomically(() => { for (const row of expired) this.#purge(row.key, row.type); });
    return expired.length + (this.fastStrings?.sweep(nowMs, limit - expired.length) ?? 0);
  }

  scan(
    cursor: number,
    count: number,
    match?: string | Uint8Array,
    type?: KeyType,
  ): ScanPage | typeof SCAN_CURSOR_EXPIRED {
    const limit = Math.max(1, Math.trunc(count));

    let resumeAfter: Uint8Array | string | null = null;
    if (cursor !== CURSOR_EXHAUSTED) {
      resumeAfter = this.#resumePosition(cursor);
      if (resumeAfter === null) {
        if (this.#cursorWasIssued(cursor)) return SCAN_CURSOR_EXPIRED;
        return { cursor: CURSOR_EXHAUSTED, keys: [] };
      }
    }

    const rows = this.#keyPage(resumeAfter, limit);

    const pattern = match === undefined ? null : ensureMatchable(patternBytes(match));
    const nowMs = this.now();
    const keys: Uint8Array[] = [];
    const expired: { key: Uint8Array; type: string }[] = [];
    let examinedLast: Uint8Array | string | null = null;

    for (const row of rows) {
      const key = asBytes(row.key);
      examinedLast = row.position ?? key;

      if (deadlineReached(row.expire_at, nowMs)) {
        if (!this.#reading && !this.fastStrings?.isCursor(row.position)) expired.push({ key, type: row.type });
      } else if (
        (type === undefined || row.type === type) &&
        (pattern === null || matchGlob(pattern, key))
      ) {
        keys.push(key);
      }
    }

    for (const row of expired) this.#purge(row.key, row.type);

    const pageWasFull = rows.length === limit;
    if (!pageWasFull || examinedLast === null) {
      if (cursor !== CURSOR_EXHAUSTED) this.#forgetCursor(cursor);
      return { cursor: CURSOR_EXHAUSTED, keys };
    }

    const id = cursor !== CURSOR_EXHAUSTED ? cursor : this.#mintNeverUsedCursorId();
    this.#collectAbandonedCursors(id);
    this.#rememberPosition(id, examinedLast);
    return { cursor: id, keys };
  }

  flush(): void {
    this.#forgetEveryKey();
    this.fastStrings?.clear();
    this.sql.exec(`DELETE FROM ${TABLE_META}`);
    for (const table of DATA_TABLES) {
      if (this.tiered || table !== TABLE_STRING) this.sql.exec(`DELETE FROM ${table}`);
    }
    this.sql.exec(`DELETE FROM ${TABLE_SCAN_CURSOR}`);
  }

  *liveFastStrings() {
    if (!this.fastStrings) return;
    for (const row of this.fastStrings.entries()) if (!deadlineReached(row.expire_at, this.now())) yield row;
  }

  dbsize(): number {
    let count = this.sql
      .exec<CountRow>(
        `SELECT COUNT(*) AS n FROM ${TABLE_META} WHERE expire_at IS NULL OR expire_at > ?`,
        this.now(),
      )
      .one().n;
    for (const _ of this.liveFastStrings()) count++;
    return count;
  }

  #remember(key: Uint8Array, row: StoredMeta | typeof KEY_IS_ABSENT, nowMs = this.now(), position?: Position): void {
    this.#memoizedKey = key;
    this.#memoizedRow = row;
    this.#memoizedPosition = position;
    this.#memoizedAt = nowMs;
  }

  #forgetEveryKey(): void {
    this.#memoizedKey = null;
    this.#memoizedRow = KEY_IS_ABSENT;
    this.#memoizedAt = NO_MEMOIZED_EPOCH;
  }

  #metaRow(key: Uint8Array, nowMs = this.now()): StoredMeta | undefined {
    if (this.#memoizedKey === key && this.#memoizedAt === nowMs) {
      return this.#memoizedRow ?? undefined;
    }

    const { row, position } = this.meta.locate(key);
    const kv = !row && this.fastStrings?.get(key);
    const found = kv ? fastMeta(kv) : row;
    this.#remember(key, found, nowMs, position);
    return found ?? undefined;
  }

  #purge(key: Uint8Array, type: string, row?: StoredMeta): void {
    this.#remember(key, KEY_IS_ABSENT);
    if (row?.kv) return this.fastStrings!.remove(key, row.kv, this.#unconfirmed);
    this.meta.byKey("DELETE FROM meta", key);

    if (!this.tiered && type === "string") return;
    const owned = valueTableOf(type);
    if (owned !== undefined) this.deletePayload(key, owned);
    else {
      for (const table of DATA_TABLES) {
        if (this.tiered || table !== TABLE_STRING) this.sql.exec(`DELETE FROM ${table} WHERE key = ?`, key);
      }
    }
  }

  protected deletePayload(key: Uint8Array, table: string): void {
    this.sql.exec(`DELETE FROM ${table} WHERE key = ?`, key);
  }

  #keyPage(after: Uint8Array | string | null, limit: number): KeyPageRow[] {
    if (this.fastStrings?.isCursor(after)) return Array.from(this.fastStrings.entries(after, limit));
    const order = this.meta.integer ? "id" : "key";
    const position = this.meta.integer ? ", CAST(id AS TEXT) AS position" : "";
    const where = after === null ? "" : ` WHERE ${order} > ?`;
    const rows = this.sql
      .exec<KeyPageRow>(
        `SELECT key, type, expire_at${position} FROM ${TABLE_META}${where} ORDER BY ${order} LIMIT ?`,
        ...(after === null ? [] : [after]),
        limit,
      )
      .toArray();
    if (this.fastStrings && rows.length < limit) {
      for (const row of this.fastStrings.entries(undefined, limit - rows.length)) rows.push(row);
    }
    return rows;
  }

  #resumePosition(cursor: number): Uint8Array | string | null {
    const row = this.sql
      .exec<{ last: SqlValue }>(`SELECT last FROM ${TABLE_SCAN_CURSOR} WHERE id = ?`, cursor)
      .toArray()[0];
    return row === undefined ? null : typeof row.last === "string" ? row.last : asBytes(row.last);
  }

  #rememberPosition(id: number, last: Uint8Array | string): void {
    this.sql.exec(
      `INSERT INTO ${TABLE_SCAN_CURSOR} (id, last, touched) VALUES (?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET last = excluded.last, touched = excluded.touched`,
      id,
      last,
      this.now(),
    );
  }

  #forgetCursor(cursor: number): void {
    this.sql.exec(`DELETE FROM ${TABLE_SCAN_CURSOR} WHERE id = ?`, cursor);
  }

  #collectAbandonedCursors(exceptCursor: number): void {
    this.sql.exec(
      `DELETE FROM ${TABLE_SCAN_CURSOR} WHERE touched < ? AND id != ?`,
      this.now() - ABANDONED_CURSOR_AFTER_MS,
      exceptCursor,
    );
  }

  #cursorWasIssued(cursor: number): boolean {
    const row = this.sql
      .exec<{ value: number }>(
        `SELECT value FROM ${TABLE_INTERNAL_COUNTERS} WHERE name = ?`,
        COUNTER_SCAN_CURSOR_ID,
      )
      .toArray()[0];
    return row !== undefined && cursor <= row.value;
  }

  #mintNeverUsedCursorId(): number {
    this.sql.exec(
      `INSERT INTO ${TABLE_INTERNAL_COUNTERS} (name, value) VALUES (?, 1)
       ON CONFLICT(name) DO UPDATE SET value = value + 1`,
      COUNTER_SCAN_CURSOR_ID,
    );
    return this.sql
      .exec<{ value: number }>(
        `SELECT value FROM ${TABLE_INTERNAL_COUNTERS} WHERE name = ?`,
        COUNTER_SCAN_CURSOR_ID,
      )
      .one().value;
  }
}
