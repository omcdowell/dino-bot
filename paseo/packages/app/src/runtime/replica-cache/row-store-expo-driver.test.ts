import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  createDeviceBlobStorage,
  phoneStoreReady,
  resetPhoneStoreForTests,
} from "@/runtime/phone-store";
import {
  openNodeExpoSqliteDatabase,
  type NodeExpoSqliteDatabase,
} from "./node-expo-sqlite-database";
import { createExpoSqliteConnection, createExpoSqliteDriver } from "./row-store-expo-driver";
import type { ReplicaRowStore } from "./row-store";
import { DEVICE_SERVER_ID } from "./row-store-schema";
import {
  createSqliteReplicaRowStore,
  type ReplicaSqliteConnection,
  type ReplicaSqliteDriver,
} from "./row-store-sqlite";

function memoryStorage() {
  const values = new Map<string, string>();
  return {
    getItem: async (key: string) => values.get(key) ?? null,
    setItem: async (key: string, value: string) => {
      values.set(key, value);
    },
    removeItem: async (key: string) => {
      values.delete(key);
    },
  };
}

/** The connection phone.sqlite had before PL1: every transaction on a second connection. */
function exclusiveTransactionConnection(database: NodeExpoSqliteDatabase): ReplicaSqliteConnection {
  return {
    exec: (sql) => database.execAsync(sql),
    run: async (sql, params = []) => {
      await database.runAsync(sql, [...params]);
    },
    all: (sql, params = []) => database.getAllAsync(sql, [...params]),
    transaction: (operation) =>
      database.withExclusiveTransactionAsync(async (transaction) => {
        await operation(exclusiveTransactionConnection(transaction));
      }),
  };
}

const heads = Array.from({ length: 40 }, (_, index) => ({
  serverId: "host",
  kind: "agent" as const,
  id: `a${index}`,
  payload: JSON.stringify({ title: `agent ${index}` }),
}));

/** A sync write (a row-store transaction) with a draft save and an outbox save landing during it. */
async function sendWhileSyncing(store: ReplicaRowStore): Promise<PromiseSettledResult<void>[]> {
  resetPhoneStoreForTests({ rowStore: store, legacy: memoryStorage(), buildEnabled: true });
  await phoneStoreReady();
  const drafts = createDeviceBlobStorage("paseo-drafts");
  const outbox = createDeviceBlobStorage("paseo-outbox");
  return Promise.allSettled([
    store.apply({ upserts: heads, deletes: [] }),
    outbox.setItem("paseo-outbox", '{"version":1,"records":[{"text":"hello"}]}'),
    drafts.setItem("paseo-drafts", '{"drafts":{}}'),
  ]);
}

describe("phone.sqlite writes (PL1)", () => {
  let dir: string;
  let file: string;
  const opened: NodeExpoSqliteDatabase[] = [];

  function open(): NodeExpoSqliteDatabase {
    const database = openNodeExpoSqliteDatabase(file);
    opened.push(database);
    return database;
  }

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "phone-store-lock-"));
    file = path.join(dir, "phone.sqlite");
  });

  afterEach(async () => {
    resetPhoneStoreForTests({});
    for (const database of opened.splice(0)) await database.closeAsync();
    rmSync(dir, { recursive: true, force: true });
  });

  it("the cause: with each transaction on its own connection, an overlapping write is refused", async () => {
    const database = open();
    const driver: ReplicaSqliteDriver = {
      open: async () => exclusiveTransactionConnection(database),
    };
    const results = await sendWhileSyncing(createSqliteReplicaRowStore(driver, 2));
    const errors = results.flatMap((result) =>
      result.status === "rejected" ? [String(result.reason)] : [],
    );
    expect(errors.length).toBeGreaterThan(0);
    expect(errors.join("\n")).toMatch(/database is locked/);
  });

  it("a sync transaction and a draft and outbox save at the same time all land", async () => {
    const store = createSqliteReplicaRowStore(
      createExpoSqliteDriver(async () => open()),
      2,
    );
    const results = await sendWhileSyncing(store);
    expect(results.map((result) => result.status)).toEqual(["fulfilled", "fulfilled", "fulfilled"]);
    expect(await store.read("host", ["agent"])).toHaveLength(heads.length);
    const device = await store.read(DEVICE_SERVER_ID, ["outbox", "draft"]);
    expect(device.map((row) => row.id).sort()).toEqual(["paseo-drafts", "paseo-outbox"]);
  });

  it("opens in WAL mode with a busy timeout", async () => {
    const connection = await createExpoSqliteDriver(async () => open()).open();
    expect(await connection.all<{ journal_mode: string }>("PRAGMA journal_mode")).toEqual([
      { journal_mode: "wal" },
    ]);
    expect(await connection.all<{ timeout: number }>("PRAGMA busy_timeout")).toEqual([
      { timeout: 5000 },
    ]);
  });

  it("a failed transaction rolls back and the next write still goes", async () => {
    const connection = createExpoSqliteConnection(open());
    await connection.exec("CREATE TABLE t (v TEXT NOT NULL)");
    const failed = connection.transaction(async (transaction) => {
      await transaction.run("INSERT INTO t (v) VALUES (?)", ["kept out"]);
      throw new Error("boom");
    });
    const next = connection.run("INSERT INTO t (v) VALUES (?)", ["after"]);
    await expect(failed).rejects.toThrow("boom");
    await next;
    expect(await connection.all("SELECT v FROM t")).toEqual([{ v: "after" }]);
  });
});
