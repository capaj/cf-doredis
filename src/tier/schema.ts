import { COMMON_TABLES, DATA_TABLES, TABLE_META, TABLE_STRING, type SqlStorage } from "../schema.js";

export const TIER_HOT = "hot";
export const TIER_WARM = "warm";
export const TIER_COLD = "cold";

const TIER_TABLES = [
  `CREATE TABLE IF NOT EXISTS ${TABLE_META} (
     key BLOB PRIMARY KEY,
     type TEXT NOT NULL,
     expire_at INTEGER,
     card INTEGER,
     tier TEXT NOT NULL DEFAULT '${TIER_HOT}',
     r2_version TEXT,
     touched_at INTEGER
   ) WITHOUT ROWID`,

  `CREATE INDEX IF NOT EXISTS meta_expire ON ${TABLE_META}(expire_at)`,

  `CREATE TABLE IF NOT EXISTS ${TABLE_STRING} (
     key BLOB PRIMARY KEY,
     val BLOB NOT NULL
   ) WITHOUT ROWID`,
];

const EXTRA_COLUMNS = {
  card: "INTEGER",
  tier: `TEXT NOT NULL DEFAULT '${TIER_HOT}'`,
  r2_version: "TEXT",
  touched_at: "INTEGER",
};

const demotesToHot = (row: string): string =>
  `UPDATE ${TABLE_META}
      SET tier = '${TIER_HOT}', r2_version = NULL
    WHERE key = ${row}.key AND tier <> '${TIER_HOT}';`;

const invalidatesTheR2Copy = (
  table: string,
  event: string,
  suffix: string,
  rows: readonly string[],
): string =>
  `CREATE TRIGGER IF NOT EXISTS ${table}_${suffix}_is_hot AFTER ${event} ON ${table}
   BEGIN
     ${rows.map(demotesToHot).join("\n     ")}
   END`;

const TIER_SCHEMA: readonly string[] = [
  `CREATE INDEX IF NOT EXISTS meta_evictable ON ${TABLE_META}(touched_at)
     WHERE tier <> '${TIER_COLD}'`,

  ...DATA_TABLES.flatMap((table) => [
    invalidatesTheR2Copy(table, "INSERT", "insert", ["NEW"]),
    invalidatesTheR2Copy(table, "UPDATE", "update", ["OLD", "NEW"]),
    invalidatesTheR2Copy(table, "DELETE", "delete", ["OLD"]),
  ]),
];

export function applyTierSchema(sql: SqlStorage): "blob" {
  const columns = new Set(sql.exec<{ name: string }>("PRAGMA table_info(meta)").toArray().map(row => row.name));
  if (columns.has("val")) throw new Error("Cannot enable tiering on a unified database");
  for (const statement of [...TIER_TABLES, ...COMMON_TABLES]) sql.exec(statement);
  if (columns.size) {
    for (const [name, type] of Object.entries(EXTRA_COLUMNS)) {
      if (!columns.has(name)) sql.exec(`ALTER TABLE ${TABLE_META} ADD COLUMN ${name} ${type}`);
    }
  }
  for (const statement of TIER_SCHEMA) sql.exec(statement);
  return "blob";
}
