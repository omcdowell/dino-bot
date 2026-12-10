import type { ReplicaSqliteConnection, ReplicaSqliteDriver, SqliteValue } from "./row-store-sqlite";

/**
 * The part of expo-sqlite's SQLiteDatabase the phone store uses. Kept as an interface (no
 * expo-sqlite import) so the driver runs in unit tests on node:sqlite as well.
 */
export interface ExpoSqliteDatabaseLike {
  execAsync(source: string): Promise<void>;
  runAsync(source: string, params: SqliteValue[]): Promise<unknown>;
  getAllAsync<Row>(source: string, params: SqliteValue[]): Promise<Row[]>;
}

/**
 * How long a statement waits for another connection's lock before SQLITE_BUSY. The store itself
 * uses one connection, so this only covers a second opener (a dev tool, an old build's leftover).
 */
export const PHONE_STORE_BUSY_TIMEOUT_MS = 5000;

/** Runs tasks one at a time, in the order they were queued; a failed task does not stop the queue. */
function createSerialQueue(): <T>(task: () => Promise<T>) => Promise<T> {
  let tail: Promise<unknown> = Promise.resolve();
  return (task) => {
    const result = tail.then(task, task);
    tail = result.catch(() => undefined);
    return result;
  };
}

/**
 * PL1: phone.sqlite has one owner. Every statement and transaction goes through one connection and
 * one queue, so a write never meets another write's lock.
 *
 * Before, each transaction ran in expo-sqlite's `withExclusiveTransactionAsync`, which opens a new
 * native connection per call. A draft save, an outbox save and a sync write overlapping (every send
 * does this) then met each other's RESERVED lock with no busy timeout and failed at once with
 * "database is locked" (finalizeAsync / prepareAsync failed in the app).
 *
 * A transaction is BEGIN IMMEDIATE on the same connection, holding the queue until COMMIT or
 * ROLLBACK, so no statement from outside the transaction can slip into it (the reason expo-sqlite
 * offers the second connection). Inside it, statements run directly on the connection; a nested
 * transaction is refused rather than deadlocking on the queue.
 */
export function createExpoSqliteConnection(
  database: ExpoSqliteDatabaseLike,
): ReplicaSqliteConnection {
  const enqueue = createSerialQueue();
  const inTransaction: ReplicaSqliteConnection = {
    exec: (sql) => database.execAsync(sql),
    run: async (sql, params = []) => {
      await database.runAsync(sql, [...params]);
    },
    all: (sql, params = []) => database.getAllAsync(sql, [...params]),
    transaction: () =>
      Promise.reject(new Error("phone store: nested transactions are not supported")),
  };
  return {
    exec: (sql) => enqueue(() => inTransaction.exec(sql)),
    run: (sql, params) => enqueue(() => inTransaction.run(sql, params)),
    all: <Row>(sql: string, params?: readonly SqliteValue[]) =>
      enqueue(() => inTransaction.all<Row>(sql, params)),
    transaction: (operation) =>
      enqueue(async () => {
        await database.execAsync("BEGIN IMMEDIATE");
        try {
          await operation(inTransaction);
          await database.execAsync("COMMIT");
        } catch (error) {
          await database.execAsync("ROLLBACK").catch(() => undefined);
          throw error;
        }
      }),
  };
}

/**
 * Opens the database with WAL (readers and the writer do not block each other) and a busy timeout,
 * then hands out the one queued connection.
 */
export function createExpoSqliteDriver(
  openDatabase: () => Promise<ExpoSqliteDatabaseLike>,
): ReplicaSqliteDriver {
  return {
    async open() {
      const database = await openDatabase();
      await database.execAsync(
        `PRAGMA journal_mode = WAL; PRAGMA busy_timeout = ${PHONE_STORE_BUSY_TIMEOUT_MS};`,
      );
      return createExpoSqliteConnection(database);
    },
  };
}
