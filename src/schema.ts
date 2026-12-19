import type { KeyType } from "./types.js";

export type SqlValue = ArrayBuffer | string | number | null;

export type SqlBinding = ArrayBuffer | ArrayBufferView | string | number | null;

export type SqlRow = Record<string, SqlValue>;

export type SqlRowShape = NonNullable<unknown>;

export interface SqlCursor<T extends SqlRowShape = SqlRow> {
  toArray(): T[];
  one(): T;
  raw<U extends SqlValue[] = SqlValue[]>(): IterableIterator<U>;
  readonly columnNames: string[];
  readonly rowsWritten: number;
}

export interface SqlStorage {
  exec<T extends SqlRowShape = SqlRow>(query: string, ...bindings: SqlBinding[]): SqlCursor<T>;
  readonly databaseSize?: number;
}

export const MAX_ROW_PAYLOAD_BYTES = 8 * 1024 * 1024 - 256;

export const TABLE_META = "meta";
export const TABLE_STRING = "str";
export const TABLE_HASH = "hash";
export const TABLE_SET = "sett";
export const TABLE_LIST = "list";
export const TABLE_ZSET = "zset";
export const TABLE_SCAN_CURSOR = "scan_cursor";
export const TABLE_INTERNAL_COUNTERS = "state";

export const COUNTER_SCAN_CURSOR_ID = "scan_cursor_seq";

export const TYPE_TABLE: Readonly<Record<Exclude<KeyType, "none">, string>> = {
  string: TABLE_STRING,
  hash: TABLE_HASH,
  list: TABLE_LIST,
  set: TABLE_SET,
  zset: TABLE_ZSET,
};

export const DATA_TABLES: readonly string[] = [
  TABLE_STRING,
  TABLE_HASH,
  TABLE_LIST,
  TABLE_SET,
  TABLE_ZSET,
];

export const COMMON_TABLES = [
  `CREATE TABLE IF NOT EXISTS ${TABLE_HASH} (
     key BLOB,
     field BLOB,
     val BLOB NOT NULL,
     PRIMARY KEY(key, field)
   ) WITHOUT ROWID`,

  `CREATE TABLE IF NOT EXISTS ${TABLE_SET} (
     key BLOB,
     member BLOB,
     PRIMARY KEY(key, member)
   ) WITHOUT ROWID`,

  `CREATE TABLE IF NOT EXISTS ${TABLE_LIST} (
     key BLOB,
     seq REAL,
     val BLOB NOT NULL,
     PRIMARY KEY(key, seq)
   ) WITHOUT ROWID`,

  `CREATE TABLE IF NOT EXISTS ${TABLE_ZSET} (
     key BLOB,
     member BLOB,
     score REAL NOT NULL,
     PRIMARY KEY(key, member)
   ) WITHOUT ROWID`,

  `CREATE INDEX IF NOT EXISTS zset_by_score ON ${TABLE_ZSET}(key, score, member)`,

  `CREATE TABLE IF NOT EXISTS ${TABLE_SCAN_CURSOR} (
     id INTEGER PRIMARY KEY,
     last BLOB NOT NULL,
     touched INTEGER NOT NULL
   )`,

  `CREATE TABLE IF NOT EXISTS ${TABLE_INTERNAL_COUNTERS} (
     name TEXT PRIMARY KEY,
     value INTEGER NOT NULL
   ) WITHOUT ROWID`,
];

export type MetaLayout = "integer" | "blob";

const createMeta = (layout: MetaLayout) =>
  `CREATE TABLE IF NOT EXISTS meta (
     ${layout === "integer" ? "id INTEGER PRIMARY KEY, key BLOB NOT NULL" : "key BLOB PRIMARY KEY"},
     type TEXT NOT NULL,
     expire_at INTEGER,
     card INTEGER,
     val BLOB
   )${layout === "blob" ? " WITHOUT ROWID" : ""}`;

export const applySchema = (sql: SqlStorage, initial: MetaLayout = "integer"): MetaLayout => {
  if (initial !== "integer" && initial !== "blob") throw new Error("Invalid DOREDIS_META_LAYOUT");
  const existing = sql.exec<{sql: string}>("SELECT sql FROM sqlite_master WHERE name = 'meta'").toArray()[0];
  if (existing && !/\bval BLOB\b/i.test(existing.sql)) {
    throw new Error("Legacy split tables require export to a fresh namespace before disabling tiering");
  }
  const layout = existing ? (/\bid INTEGER PRIMARY KEY\b/i.test(existing.sql) ? "integer" : "blob") : initial;
  sql.exec(createMeta(layout));
  sql.exec("CREATE INDEX IF NOT EXISTS meta_expire ON meta(expire_at) WHERE expire_at IS NOT NULL");
  for (const statement of COMMON_TABLES) sql.exec(statement);
  return layout;
};
