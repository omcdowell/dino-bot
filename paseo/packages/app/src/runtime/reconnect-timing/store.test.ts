import { describe, expect, it } from "vitest";
import type { ReconnectTimingRecord } from "@getpaseo/client";
import { ReconnectTimingStore, type ReconnectTimingStorage } from "./store";

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.UTC(2026, 11, 1);

/** A real key-value store in memory, with a count of writes. */
class MemoryStorage implements ReconnectTimingStorage {
  readonly data = new Map<string, string>();
  writes = 0;
  async getItem(key: string): Promise<string | null> {
    return this.data.get(key) ?? null;
  }
  async setItem(key: string, value: string): Promise<void> {
    this.writes += 1;
    this.data.set(key, value);
  }
}

function record(id: string, at = NOW): ReconnectTimingRecord {
  return {
    v: 1,
    id,
    trigger: "foreground",
    at: new Date(at).toISOString(),
    outcome: "ok",
    ph: { hello: 400 },
    transport: "direct-tailnet",
    e2ee: true,
    attempts: 1,
    races: 0,
    backoffMs: 0,
    tries: [],
  };
}

function setup(options: { maxRecords?: number; storage?: MemoryStorage } = {}) {
  const storage = options.storage ?? new MemoryStorage();
  const timers: Array<() => void> = [];
  const store = new ReconnectTimingStore({
    storage,
    now: () => NOW,
    maxRecords: options.maxRecords,
    setTimer: (fn) => {
      timers.push(fn);
      return timers.length;
    },
    clearTimer: () => {},
  });
  return { store, storage, timers };
}

const ids = (store: ReconnectTimingStore) => store.all().map((entry) => entry.r.id);

describe("ReconnectTimingStore", () => {
  it("adds without writing; one write later covers a burst", async () => {
    const { store, storage, timers } = setup();
    store.add("srv", record("a"));
    store.add("srv", record("b"));
    expect(storage.writes).toBe(0);
    expect(timers).toHaveLength(1);
    timers[0]!();
    await store.flush();
    const saved = JSON.parse(storage.data.get("paseo.reconnect-timing.v1")!) as unknown[];
    expect(saved).toHaveLength(2);
  });

  it("keeps only the newest records past the cap", () => {
    const { store } = setup({ maxRecords: 3 });
    for (const id of ["a", "b", "c", "d", "e"]) store.add("srv", record(id));
    expect(ids(store)).toEqual(["c", "d", "e"]);
  });

  it("drops records older than 14 days", () => {
    const { store } = setup();
    store.add("srv", record("old", NOW - 15 * DAY));
    store.add("srv", record("recent", NOW - 13 * DAY));
    expect(ids(store)).toEqual(["recent"]);
  });

  it("gives each host its own unsent records, oldest first, and remembers what was sent", () => {
    const { store } = setup();
    store.add("one", record("a"));
    store.add("two", record("b"));
    store.add("one", record("c"));
    store.add("one", record("d"));
    expect(store.unsent("one", 2).map((r) => r.id)).toEqual(["a", "c"]);
    store.markSent(["a", "c"]);
    expect(store.unsent("one", 10).map((r) => r.id)).toEqual(["d"]);
    expect(store.unsent("two", 10).map((r) => r.id)).toEqual(["b"]);
  });

  it("survives a restart, keeping the sent marks and putting older records first", async () => {
    const first = setup();
    first.store.add("srv", record("a"));
    first.store.add("srv", record("b"));
    first.store.markSent(["a"]);
    await first.store.flush();

    const second = setup({ storage: first.storage });
    second.store.add("srv", record("c"));
    await second.store.load();
    expect(ids(second.store)).toEqual(["a", "b", "c"]);
    expect(second.store.unsent("srv", 10).map((r) => r.id)).toEqual(["b", "c"]);
  });

  it("starts empty from storage it cannot read", async () => {
    const storage = new MemoryStorage();
    storage.data.set("paseo.reconnect-timing.v1", "{not json");
    const { store } = setup({ storage });
    await store.load();
    expect(store.all()).toEqual([]);
    store.add("srv", record("a"));
    await store.flush();
    expect(JSON.parse(storage.data.get("paseo.reconnect-timing.v1")!)).toHaveLength(1);
  });
});
