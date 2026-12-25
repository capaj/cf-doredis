import type { MetaLayout, SqlBinding, SqlCursor, SqlRow, SqlRowShape, SqlStorage } from "./schema.js";

export interface MetaRow {
  readonly type: string;
  readonly expire_at: number | null;
}

export type Position = readonly [hash: number, slot: number];

const MASK = 0x7fff_ffff;
const BUCKET = `id BETWEEN (? << 31) AND ((? << 31) | ${MASK})`;
const ID = "((? << 31) | ?)";

// The hash is part of the on-disk format. SQLite alone assembles the 63-bit rowid.
export function keyHash(key: Uint8Array): number {
  let hash = 0x811c9dc5;
  for (const byte of key) hash = Math.imul(hash ^ byte, 0x01000193);
  return hash >>> 0;
}

export class MetaTable {
  readonly integer: boolean;

  constructor(readonly sql: SqlStorage, layout: MetaLayout) {
    this.integer = layout === "integer";
  }

  byKey<T extends SqlRowShape = SqlRow>(
    query: string, key: Uint8Array, ...args: SqlBinding[]
  ): SqlCursor<T> {
    if (!this.integer) return this.sql.exec<T>(query + " WHERE key = ?", ...args, key);
    const hash = keyHash(key);
    const limit = query.startsWith("SELECT") ? " LIMIT 1" : "";
    return this.sql.exec<T>(`${query} WHERE ${BUCKET} AND key = ?${limit}`, ...args, hash, hash, key);
  }

  replaceValue(key: Uint8Array, position: Position | undefined, value: Uint8Array) {
    const id = position ? `id = ${ID} AND ` : "";
    this.sql.exec(`UPDATE meta SET val = ? WHERE ${id}key = ? AND val IS NOT ?1`, value, ...(position ?? []), key);
  }

  locate(key: Uint8Array): { row: MetaRow | null; position?: Position } {
    if (!this.integer) {
      return { row: this.byKey<MetaRow>("SELECT type, expire_at FROM meta", key).toArray()[0] ?? null };
    }
    const hash = keyHash(key);
    const query = `SELECT type, expire_at, id & ${MASK} AS slot, key = ? AS hit
                   FROM meta WHERE ${BUCKET} ORDER BY id`;
    const first = this.sql.exec<MetaRow & { slot: number; hit: number }>(
      query + " LIMIT 1", key, hash, hash,
    ).toArray()[0];
    if (!first) return { row: null, position: [hash, 0] };
    if (first.hit) return { row: first, position: [hash, first.slot] };
    const rows = this.sql.exec(query, key, hash, hash);
    let free = 0;
    for (const [type, expire_at, slot, matches] of rows.raw<[string, number | null, number, number]>()) {
      if (matches) return { row: { type, expire_at }, position: [hash, slot] };
      if (slot === free) free++;
    }
    if (free > MASK) throw new Error("SQLite key bucket full");
    return { row: null, position: [hash, free] };
  }

  upsert(key: Uint8Array, position: Position | undefined, columns: string, values: SqlBinding[], update: string) {
    const params = values.map(() => "?").join(", ");
    if (position) {
      const written = this.sql.exec(
        `INSERT INTO meta (id, key, ${columns}) VALUES (${ID}, ?, ${params})
         ON CONFLICT(id) DO UPDATE SET ${update} WHERE meta.key = excluded.key`,
        ...position, key, ...values,
      ).rowsWritten;
      if (!written) throw new Error("SQLite key position changed");
    } else {
      this.sql.exec(
        `INSERT INTO meta (key, ${columns}) VALUES (?, ${params}) ON CONFLICT(key) DO UPDATE SET ${update}`,
        key, ...values,
      );
    }
  }

  transfer(from: Uint8Array, to: Uint8Array, position: Position | undefined, copy: boolean) {
    const prefix = position ? `id = ${ID}, ` : "";
    const query = copy
      ? `INSERT INTO meta (${position ? "id, " : ""}key, type, val, expire_at, card)
         SELECT ${position ? ID + ", " : ""}?, type, val, expire_at, card FROM meta`
      : `UPDATE meta SET ${prefix}key = ?`;
    this.byKey(query, from, ...(position ?? []), to);
  }
}
