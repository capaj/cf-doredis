import { DATA_TABLES, TABLE_META, TABLE_STRING, TYPE_TABLE, type SqlStorage, type SqlValue } from "../schema.js";
import { Store, asBytes } from "../store.js";
import type { KeyType } from "../types.js";
import { TIER_COLD, TIER_HOT, TIER_WARM, applyTierSchema } from "./schema.js";

export type Tier = typeof TIER_HOT | typeof TIER_WARM | typeof TIER_COLD;

export interface EvictionCandidate {
  key: Uint8Array;
  tier: Tier;
  type: KeyType;
  bytes: number;
  ttlMs: number | null;
  idleMs: number;
}

const NEVER_TOUCHED = Number.POSITIVE_INFINITY;

const EVICT_ANYTHING_NOT_ALREADY_EXPIRED = 0;

export const TOUCH_CLOCK_RESOLUTION_MS = 1_000;

export const TOUCH_SAMPLE_ONE_IN = 16;

const FNV_OFFSET_BASIS = 0x811c9dc5;
const FNV_PRIME = 0x01000193;

export const ESTIMATED_BYTES_PER_ELEMENT = 64;

const NOTHING_TO_RECLAIM = 0;

const WARM_NEEDS_A_VERSION = "markWarm needs the R2 version it is vouching for";

const COLD_NEEDS_AN_UPLOAD = "markCold refused: only a warm key has an R2 copy to fall back on";

const touchIsSampled = (key: Uint8Array, nowMs: number): boolean => {
  let hash = FNV_OFFSET_BASIS;
  for (const byte of key) hash = Math.imul(hash ^ byte, FNV_PRIME);
  hash = Math.imul(hash ^ Math.floor(nowMs / TOUCH_CLOCK_RESOLUTION_MS), FNV_PRIME);
  return (hash >>> 0) % TOUCH_SAMPLE_ONE_IN === 0;
};

const asTier = (stored: string | null | undefined): Tier =>
  stored === TIER_WARM || stored === TIER_COLD ? stored : TIER_HOT;

const STRAY_ROWS_OUTSIDE: Readonly<Record<string, string>> = Object.fromEntries(
  DATA_TABLES.map((owned) => [
    owned,
    `${DATA_TABLES.filter((other) => other !== owned)
      .map((other) => `SELECT 1 AS found FROM ${other} WHERE key = ?`)
      .join(" UNION ALL ")} LIMIT 1`,
  ]),
);

interface TierRow {
  tier: string;
  r2_version: string | null;
}

interface CandidateRow {
  key: SqlValue;
  type: string;
  tier: string;
  card: number | null;
  expire_at: number | null;
  touched_at: number | null;
  val_bytes: number | null;
}

interface FoundRow {
  found: number;
}

export class TieredStore extends Store {
  override readonly tiered = true;
  protected override readonly stringColumn = "(SELECT val FROM str WHERE str.key = meta.key)";

  protected override initialize(sql: SqlStorage) {
    return applyTierSchema(sql);
  }

  protected override saveType(key: Uint8Array, type: KeyType): void {
    this.sql.exec(
      `INSERT INTO ${TABLE_META} (key, type, expire_at, tier, r2_version, touched_at)
       VALUES (?, ?, NULL, ?, NULL, ?)
       ON CONFLICT(key) DO UPDATE SET
         type = excluded.type,
         tier = excluded.tier,
         r2_version = NULL,
         touched_at = excluded.touched_at`,
      key,
      type,
      TIER_HOT,
      this.now(),
    );
  }

  override putString(key: Uint8Array, value: Uint8Array, deadline: number | null, previous: KeyType): void {
    this.sql.exec(
      "INSERT INTO str (key, val) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET val = excluded.val",
      key, value,
    );
    if (previous !== "none" && previous !== "string") {
      this.sql.exec(`DELETE FROM ${TYPE_TABLE[previous]} WHERE key = ?`, key);
    }
    this.track(key, "string");
    if (deadline === null) this.persist(key);
    else if (deadline !== this.deadlineOf(key)) this.expireAt(key, deadline);
  }

  override updateString(key: Uint8Array, value: Uint8Array): void {
    this.sql.exec("UPDATE str SET val = ? WHERE key = ?", value, key);
  }

  override transfer(from: Uint8Array, to: Uint8Array, type: Exclude<KeyType, "none">, copy: boolean): void {
    const deadline = this.deadlineOf(from);
    this.transferPayload(from, to, type, copy);
    if (!copy) this.untrack(from);
    this.track(to, type);
    if (deadline !== null) this.expireAt(to, deadline);
  }

  protected override deletePayload(key: Uint8Array, table: string): void {
    super.deletePayload(key, table);
    if (this.#strayRowsOutside(table, key)) {
      for (const other of DATA_TABLES) {
        if (other !== table) super.deletePayload(key, other);
      }
    }
  }

  dropIfEmpty(key: Uint8Array, type: KeyType): void {
    if (type === "none") return;
    const remaining = this.sql
      .exec<{ n: number }>(`SELECT COUNT(*) AS n FROM ${TYPE_TABLE[type]} WHERE key = ?`, key)
      .one().n;
    if (remaining === 0 && this.tierOf(key) !== TIER_COLD) this.drop(key);
  }

  tierOf(key: Uint8Array): Tier {
    if (this.typeOf(key) === "none") return TIER_HOT;
    return asTier(this.#tierRow(key)?.tier);
  }

  r2VersionOf(key: Uint8Array): string | null {
    if (this.typeOf(key) === "none") return null;
    return this.#tierRow(key)?.r2_version ?? null;
  }

  markHot(key: Uint8Array): void {
    this.sql.exec(
      `UPDATE ${TABLE_META} SET tier = ?, r2_version = NULL, touched_at = ? WHERE key = ?`,
      TIER_HOT,
      this.now(),
      key,
    );
  }

  markWarm(key: Uint8Array, version: string): void {
    if (version.length === 0) throw new Error(WARM_NEEDS_A_VERSION);
    if (this.typeOf(key) === "none") return;
    this.sql.exec(
      `UPDATE ${TABLE_META} SET tier = ?, r2_version = ? WHERE key = ?`,
      TIER_WARM,
      version,
      key,
    );
  }

  markCold(key: Uint8Array): void {
    const type = this.typeOf(key);
    if (type === "none") return;
    const row = this.#tierRow(key);
    if (row === undefined) return;

    const tier = asTier(row.tier);
    if (tier === TIER_COLD) return;
    if (tier !== TIER_WARM) throw new Error(COLD_NEEDS_AN_UPLOAD);

    this.sql.exec(`DELETE FROM ${TYPE_TABLE[type]} WHERE key = ?`, key);
    this.sql.exec(
      `UPDATE ${TABLE_META} SET tier = ?, r2_version = ? WHERE key = ?`,
      TIER_COLD,
      row.r2_version,
      key,
    );
  }

  touch(key: Uint8Array, nowMs: number): void {
    if (touchIsSampled(key, nowMs)) {
      this.sql.exec(
        `UPDATE ${TABLE_META} SET touched_at = ?
          WHERE key = ? AND (touched_at IS NULL OR touched_at <= ?)`,
        nowMs,
        key,
        nowMs - TOUCH_CLOCK_RESOLUTION_MS,
      );
      return;
    }
    this.sql.exec(
      `UPDATE ${TABLE_META} SET touched_at = ? WHERE key = ? AND touched_at IS NULL`,
      nowMs,
      key,
    );
  }

  evictionCandidates(
    limit: number,
    expiringWithinMs: number = EVICT_ANYTHING_NOT_ALREADY_EXPIRED,
  ): EvictionCandidate[] {
    const nowMs = this.now();
    const rows = this.sql
      .exec<CandidateRow>(
        `SELECT key, type, tier, card, expire_at, touched_at,
                CASE WHEN type = 'string'
                     THEN (SELECT LENGTH(val) FROM ${TABLE_STRING}
                            WHERE ${TABLE_STRING}.key = ${TABLE_META}.key)
                     END AS val_bytes
           FROM ${TABLE_META}
          WHERE tier <> '${TIER_COLD}'
            AND (expire_at IS NULL OR expire_at > ?)
          ORDER BY touched_at ASC
          LIMIT ?`,
        nowMs + Math.max(0, expiringWithinMs),
        Math.max(0, Math.trunc(limit)),
      )
      .toArray();

    return rows.map((row) => {
      const key = asBytes(row.key);
      const type = row.type as KeyType;
      return {
        key,
        tier: asTier(row.tier),
        type,
        bytes: this.#reclaimableBytes(row, key, type),
        ttlMs: row.expire_at === null ? null : row.expire_at - nowMs,
        idleMs: row.touched_at === null ? NEVER_TOUCHED : nowMs - row.touched_at,
      };
    });
  }

  #reclaimableBytes(row: CandidateRow, key: Uint8Array, type: KeyType): number {
    if (type === "none") return NOTHING_TO_RECLAIM;
    if (type === "string") return key.length + (row.val_bytes ?? 0);
    const elements = row.card ?? this.#countOnceAndRemember(key, type);
    return elements * (key.length + ESTIMATED_BYTES_PER_ELEMENT);
  }

  #countOnceAndRemember(key: Uint8Array, type: Exclude<KeyType, "none">): number {
    const counted = this.sql
      .exec<{ n: number }>(`SELECT COUNT(*) AS n FROM ${TYPE_TABLE[type]} WHERE key = ?`, key)
      .one().n;
    this.sql.exec(
      `UPDATE ${TABLE_META} SET card = ? WHERE key = ? AND card IS NULL`,
      counted,
      key,
    );
    return counted;
  }

  #tierRow(key: Uint8Array): TierRow | undefined {
    return this.sql
      .exec<TierRow>(`SELECT tier, r2_version FROM ${TABLE_META} WHERE key = ?`, key)
      .toArray()[0];
  }

  #strayRowsOutside(owned: string, key: Uint8Array): boolean {
    const probe = STRAY_ROWS_OUTSIDE[owned] as string;
    return (
      this.sql.exec<FoundRow>(probe, key, key, key, key).toArray().length > 0
    );
  }
}
