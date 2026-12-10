import { deleteDatabaseAsync, openDatabaseAsync } from "expo-sqlite";
import type { ReplicaRowStore } from "./row-store";
import { REPLICA_ROW_STORE_SCHEMA_VERSION } from "./row-store-schema";
import {
  copyLegacyReplicaRows,
  createSqliteReplicaRowStore,
  type ReplicaSqliteConnection,
  type ReplicaSqliteDriver,
} from "./row-store-sqlite";
import { createExpoSqliteConnection, createExpoSqliteDriver } from "./row-store-expo-driver";

export type {
  ReplicaHostRows,
  ReplicaRow,
  ReplicaRowChanges,
  ReplicaRowKey,
  ReplicaRowKind,
  ReplicaRowStore,
} from "./row-store";
export { REPLICA_ROW_STORE_SCHEMA_VERSION, REPLICA_SINGLETON_ROW_ID } from "./row-store-schema";

/** R10: the one on-device store (collections, cursors, outbox, drafts). */
const DATABASE_NAME = "phone.sqlite";
// COMPAT(phone-store-rename): the pre-R10 replica database, copied once into phone.sqlite. Remove after 2027-03.
const LEGACY_DATABASE_NAME = "paseo-replica-row-store.db";
const LEGACY_COPIED_META_KEY = "legacy_replica_copied";

// PL1: one connection and one queue own phone.sqlite (row-store-expo-driver.ts).
const expoSqliteDriver: ReplicaSqliteDriver = createExpoSqliteDriver(() =>
  openDatabaseAsync(DATABASE_NAME),
);

async function copyLegacyReplicaOnce(connection: ReplicaSqliteConnection): Promise<void> {
  const done = await connection.all<{ value: string }>("SELECT value FROM meta WHERE key = ?", [
    LEGACY_COPIED_META_KEY,
  ]);
  if (done[0]) return;
  try {
    const legacy = await openDatabaseAsync(LEGACY_DATABASE_NAME);
    try {
      await copyLegacyReplicaRows(createExpoSqliteConnection(legacy), connection);
    } finally {
      await legacy.closeAsync();
    }
    await deleteDatabaseAsync(LEGACY_DATABASE_NAME).catch(() => undefined);
  } catch (error) {
    // A cache: on failure the app re-downloads what it shows. Never block opening the store.
    console.warn("[PhoneStore] legacy replica copy failed", error);
  }
  await connection.run("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)", [
    LEGACY_COPIED_META_KEY,
    "1",
  ]);
}

export function createReplicaRowStore(): ReplicaRowStore {
  return createSqliteReplicaRowStore(expoSqliteDriver, REPLICA_ROW_STORE_SCHEMA_VERSION, {
    afterOpen: copyLegacyReplicaOnce,
  });
}
