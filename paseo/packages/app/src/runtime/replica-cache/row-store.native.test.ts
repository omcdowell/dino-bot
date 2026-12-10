import { describe, expect, it } from "vitest";
import { runReplicaRowStoreContract } from "./row-store.contract";
import { createNodeSqliteDriver } from "./node-sqlite-driver";
import { copyLegacyReplicaRows, createSqliteReplicaRowStore } from "./row-store-sqlite";
import { REPLICA_ROW_KINDS } from "./row-store-schema";

runReplicaRowStoreContract("SQLite", async () => {
  const driver = createNodeSqliteDriver();
  return {
    store: createSqliteReplicaRowStore(driver, 1),
    async openWithSchemaVersion(schemaVersion) {
      const store = createSqliteReplicaRowStore(driver, schemaVersion);
      await store.open();
      return store;
    },
  };
});

describe("R10 phone.sqlite", () => {
  it("widens an older table's kind CHECK in place, keeping its rows", async () => {
    const driver = createNodeSqliteDriver();
    // A store written by a build that knew only the first seven kinds.
    const kinds = REPLICA_ROW_KINDS.slice(0, 7)
      .map((kind) => `'${kind}'`)
      .join(", ");
    driver.database.exec(`CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)`);
    driver.database.exec(`INSERT INTO meta (key, value) VALUES ('schema_version', '1')`);
    driver.database.exec(`CREATE TABLE rows (
      server_id TEXT NOT NULL,
      kind TEXT NOT NULL CHECK (kind IN (${kinds})),
      id TEXT NOT NULL,
      payload TEXT NOT NULL,
      bytes INTEGER NOT NULL DEFAULT 0,
      touched_at INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (server_id, kind, id)
    )`);
    driver.database.exec(
      `INSERT INTO rows (server_id, kind, id, payload, bytes, touched_at) VALUES ('host', 'agent', 'a1', '{}', 2, 1)`,
    );
    const store = createSqliteReplicaRowStore(driver, 1);
    await store.open();
    await store.apply({
      upserts: [
        { serverId: "host", kind: "cursor", id: "heads", payload: '{"e":"x","s":1}' },
        { serverId: "@device", kind: "outbox", id: "paseo-outbox", payload: "[]" },
        { serverId: "@device", kind: "draft", id: "paseo-drafts", payload: "{}" },
      ],
      deletes: [],
    });
    expect((await store.read("host", ["agent", "cursor"])).map((row) => row.id).sort()).toEqual([
      "a1",
      "heads",
    ]);
    expect(await store.read("@device", ["outbox", "draft"])).toHaveLength(2);
  });

  it("copies the old replica database's rows once, without overwriting newer ones", async () => {
    const legacyDriver = createNodeSqliteDriver();
    const legacy = createSqliteReplicaRowStore(legacyDriver, 1);
    await legacy.open();
    const upserts = Array.from({ length: 450 }, (_, index) => ({
      serverId: "host",
      kind: "agent" as const,
      id: `a${index}`,
      payload: JSON.stringify({ old: index }),
    }));
    await legacy.apply({ upserts, deletes: [] });

    const targetDriver = createNodeSqliteDriver();
    const target = createSqliteReplicaRowStore(targetDriver, 1);
    await target.open();
    await target.apply({
      upserts: [{ serverId: "host", kind: "agent", id: "a0", payload: '{"new":true}' }],
      deletes: [],
    });
    const copied = await copyLegacyReplicaRows(
      await legacyDriver.open(),
      await targetDriver.open(),
    );
    expect(copied).toBe(450);
    const rows = await target.read("host", ["agent"]);
    expect(rows).toHaveLength(450);
    expect(rows.find((row) => row.id === "a0")?.payload).toBe('{"new":true}');
  });
});
