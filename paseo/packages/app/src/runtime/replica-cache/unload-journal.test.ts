import { describe, expect, it, vi } from "vitest";
import type { ReplicaRow, ReplicaRowChanges, ReplicaRowIndexEntry } from "./row-store";
import {
  createUnloadJournal,
  replayUnloadJournal,
  UNLOAD_JOURNAL_KEY,
  type UnloadJournalGroup,
  type UnloadJournalStorage,
} from "./unload-journal";
import { createDeviceUnloadJournal as createNativeUnloadJournal } from "./unload-journal-factory.native";

class MemoryLocalStorage implements UnloadJournalStorage {
  readonly items = new Map<string, string>();
  /** setItem throws (a quota error) for values longer than this. */
  quotaChars = Number.POSITIVE_INFINITY;
  getItem(key: string): string | null {
    return this.items.get(key) ?? null;
  }
  setItem(key: string, value: string): void {
    if (value.length > this.quotaChars) throw new DOMException("full", "QuotaExceededError");
    this.items.set(key, value);
  }
  removeItem(key: string): void {
    this.items.delete(key);
  }
}

function row(
  id: string,
  payload = `{"id":"${id}"}`,
  kind: ReplicaRow["kind"] = "agent",
): ReplicaRow {
  return { serverId: "host", kind, id, payload };
}

function group(...rows: ReplicaRow[]): UnloadJournalGroup {
  return { upserts: rows, deletes: [] };
}

function memoryStore(entries: ReplicaRowIndexEntry[] = []) {
  const applied: ReplicaRowChanges[] = [];
  return {
    applied,
    store: {
      readIndex: vi.fn(async () => entries),
      apply: vi.fn(async (changes: ReplicaRowChanges) => {
        applied.push(changes);
      }),
    } as unknown as Parameters<typeof replayUnloadJournal>[0],
  };
}

describe("unload journal (web, offline-save)", () => {
  it("keeps what was written and reads it back, the last change to a row winning", () => {
    const storage = new MemoryLocalStorage();
    const journal = createUnloadJournal(storage);
    journal.write(
      [
        group(row("a", "old"), row("b")),
        { upserts: [], deletes: [{ serverId: "host", kind: "agent", id: "b" }] },
        group(row("a", "new")),
      ],
      1_000,
    );
    const taken = journal.take();
    expect(taken?.writtenAt).toBe(1_000);
    expect(taken?.changes.upserts).toEqual([row("a", "new")]);
    expect(taken?.changes.deletes).toEqual([{ serverId: "host", kind: "agent", id: "b" }]);
  });

  it("writes nothing when there is nothing to keep", () => {
    const storage = new MemoryLocalStorage();
    createUnloadJournal(storage).write([], 1);
    expect(storage.items.size).toBe(0);
  });

  it("ignores and removes a journal of an unknown version, or one that does not parse", () => {
    const storage = new MemoryLocalStorage();
    const log = vi.fn();
    const journal = createUnloadJournal(storage, { log });
    storage.setItem(UNLOAD_JOURNAL_KEY, JSON.stringify({ v: 2, writtenAt: 1, rows: [] }));
    expect(journal.take()).toBeNull();
    expect(storage.items.has(UNLOAD_JOURNAL_KEY)).toBe(false);
    storage.setItem(UNLOAD_JOURNAL_KEY, "{not json");
    expect(journal.take()).toBeNull();
    expect(storage.items.has(UNLOAD_JOURNAL_KEY)).toBe(false);
    storage.setItem(
      UNLOAD_JOURNAL_KEY,
      JSON.stringify({
        v: 1,
        writtenAt: 1,
        upserts: [{ serverId: "h", kind: "nope", id: "x" }],
        deletes: [],
      }),
    );
    expect(journal.take()).toBeNull();
    expect(log).toHaveBeenCalledTimes(3);
    expect(log.mock.calls[0]?.[0]).toContain("version 2");
  });

  it("over the cap keeps the newest changes that fit, whole, and never a cursor or checkpoint", () => {
    const storage = new MemoryLocalStorage();
    const log = vi.fn();
    const journal = createUnloadJournal(storage, { maxChars: 520, log });
    const big = (id: string) => row(id, "x".repeat(150));
    journal.write(
      [
        group(big("oldest")),
        { ...group(row("singleton", "{}", "checkpoint")), onlyIfComplete: true },
        group(big("older")),
        group(big("newest")),
      ],
      5,
    );
    const taken = journal.take();
    expect(taken?.changes.upserts.map((kept) => kept.id)).toEqual(["older", "newest"]);
    expect(log).toHaveBeenCalledTimes(1);
  });

  it("on a quota error keeps fewer, newest first, and does not throw", () => {
    const storage = new MemoryLocalStorage();
    const log = vi.fn();
    const journal = createUnloadJournal(storage, { log });
    const groups = Array.from({ length: 8 }, (_, index) =>
      group(row(`r${index}`, "y".repeat(100))),
    );
    storage.quotaChars = 500;
    expect(() => journal.write(groups, 9)).not.toThrow();
    const ids = journal.take()?.changes.upserts.map((kept) => kept.id) ?? [];
    expect(ids.length).toBeGreaterThan(0);
    expect(ids.length).toBeLessThan(8);
    expect(ids.at(-1)).toBe("r7");
    expect(log).toHaveBeenCalledTimes(1);
  });

  it("a storage that always throws costs nothing but the journal", () => {
    const journal = createUnloadJournal(
      {
        getItem: () => {
          throw new Error("denied");
        },
        setItem: () => {
          throw new Error("denied");
        },
        removeItem: () => {
          throw new Error("denied");
        },
      },
      { log: () => undefined },
    );
    expect(() => journal.write([group(row("a"))], 1)).not.toThrow();
    expect(journal.take()).toBeNull();
  });

  it("remove leaves a newer journal written since it was taken", () => {
    const storage = new MemoryLocalStorage();
    const journal = createUnloadJournal(storage);
    journal.write([group(row("a"))], 1);
    const taken = journal.take();
    if (!taken) throw new Error("no journal");
    journal.write([group(row("b"))], 2);
    journal.remove(taken);
    expect(journal.take()?.writtenAt).toBe(2);
  });

  it("replay leaves rows the store wrote or touched since, so replaying twice changes nothing", async () => {
    const { store, applied } = memoryStore([
      { serverId: "host", kind: "agent", id: "older", bytes: 1, touchedAt: 99 },
      { serverId: "host", kind: "agent", id: "same", bytes: 1, touchedAt: 100 },
      { serverId: "host", kind: "agent", id: "newer", bytes: 1, touchedAt: 101 },
    ]);
    const journal = {
      writtenAt: 100,
      changes: {
        upserts: [row("older"), row("same"), row("newer"), row("missing")],
        deletes: [{ serverId: "host", kind: "agent" as const, id: "newer" }],
      },
    };
    await replayUnloadJournal(store, journal);
    expect(applied).toEqual([{ upserts: [row("older"), row("missing")], deletes: [] }]);
  });

  it("native keeps no journal (SQLite writes survive; the first-copy rule covers a kill)", () => {
    expect(createNativeUnloadJournal()).toBeNull();
  });
});
