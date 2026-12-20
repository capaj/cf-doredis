import type { SqlBinding, SqlCursor, SqlRow, SqlRowShape, SqlStorage, SqlValue } from "./schema.js";

export class Meter {
  readonly boot = crypto.randomUUID();
  rowsRead = 0;
  rowsWritten = 0;
  kvReads = 0;
  kvWrites = 0;
  statements = 0;
  setAlarms = 0;
  alarms = 0;
  messages = 0;
  connections = 0;
  rpcSessions = 0;
  rpcBatches = 0;
  rpcCommands = 0;
  rest = 0;
  handlerMs = 0;

  wrap(sql: SqlStorage): SqlStorage {
    const meter = this;
    return {
      get databaseSize() { return sql.databaseSize ?? 0 },
      exec<T extends SqlRowShape = SqlRow>(query: string, ...args: SqlBinding[]): SqlCursor<T> {
        const c = sql.exec<T>(query, ...args) as SqlCursor<T> & { rowsRead: number };
        meter.statements++;
        let reads = 0, writes = 0;
        function count() {
          meter.rowsRead += c.rowsRead - reads;
          meter.rowsWritten += c.rowsWritten - writes;
          reads = c.rowsRead;
          writes = c.rowsWritten;
        }
        count();
        return {
          get rowsWritten() { return c.rowsWritten },
          get columnNames() { return c.columnNames },
          one() { try { return c.one() } finally { count() } },
          toArray() { try { return c.toArray() } finally { count() } },
          *raw<U extends SqlValue[] = SqlValue[]>() {
            try { yield* c.raw<U>() } finally { count() }
          },
        };
      },
    };
  }
}
