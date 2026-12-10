import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import type { ExpoSqliteDatabaseLike } from "./row-store-expo-driver";
import type { SqliteValue } from "./row-store-sqlite";

/**
 * Tests only: expo-sqlite's SQLiteDatabase shape on node:sqlite, on a real file. Like expo-sqlite,
 * each call is asynchronous (other work interleaves between statements), no busy timeout is set
 * unless the database asks for one, and `withExclusiveTransactionAsync` runs its task on a second
 * connection to the same file (expo-sqlite's Transaction.createAsync with useNewConnection).
 */
export interface NodeExpoSqliteDatabase extends ExpoSqliteDatabaseLike {
  withExclusiveTransactionAsync(
    task: (txn: NodeExpoSqliteDatabase) => Promise<void>,
  ): Promise<void>;
  closeAsync(): Promise<void>;
}

export function openNodeExpoSqliteDatabase(path: string): NodeExpoSqliteDatabase {
  const database = new DatabaseSync(path);
  return {
    async execAsync(source) {
      await Promise.resolve();
      database.exec(source);
    },
    async runAsync(source, params: SqliteValue[]) {
      await Promise.resolve();
      return database.prepare(source).run(...(params as SQLInputValue[]));
    },
    async getAllAsync<Row>(source: string, params: SqliteValue[]) {
      await Promise.resolve();
      return database.prepare(source).all(...(params as SQLInputValue[])) as Row[];
    },
    async withExclusiveTransactionAsync(task) {
      const transaction = openNodeExpoSqliteDatabase(path);
      let error: unknown;
      try {
        await transaction.execAsync("BEGIN");
        await task(transaction);
        await transaction.execAsync("COMMIT");
      } catch (caught) {
        await transaction.execAsync("ROLLBACK").catch(() => undefined);
        error = caught;
      } finally {
        await transaction.closeAsync();
      }
      if (error) throw error;
    },
    async closeAsync() {
      database.close();
    },
  };
}
