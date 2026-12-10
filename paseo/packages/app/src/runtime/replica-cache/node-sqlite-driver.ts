import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import type { ReplicaSqliteConnection, ReplicaSqliteDriver, SqliteValue } from "./row-store-sqlite";

/** Tests only: the SQLite row store on node:sqlite (in memory unless a path is given). */
export function createNodeSqliteDriver(
  path = ":memory:",
): ReplicaSqliteDriver & { database: DatabaseSync } {
  const database = new DatabaseSync(path);

  function connection(): ReplicaSqliteConnection {
    return {
      async exec(sql) {
        database.exec(sql);
      },
      async run(sql, params = []) {
        database.prepare(sql).run(...(params as SQLInputValue[]));
      },
      async all<Row>(sql: string, params: readonly SqliteValue[] = []) {
        return database.prepare(sql).all(...(params as SQLInputValue[])) as Row[];
      },
      async transaction(operation) {
        database.exec("BEGIN IMMEDIATE");
        try {
          await operation(connection());
          database.exec("COMMIT");
        } catch (error) {
          database.exec("ROLLBACK");
          throw error;
        }
      },
    };
  }

  return {
    database,
    async open() {
      return connection();
    },
  };
}
