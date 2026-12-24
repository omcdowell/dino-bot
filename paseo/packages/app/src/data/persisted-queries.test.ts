// @vitest-environment jsdom
import { QueryClient } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PersistedQueryClient } from "@/plugins/plugin-cache";
import { createPersistedQueries, type PersistedQueriesStorage } from "./persisted-queries";

function memoryStorage() {
  const items = new Map<string, string>();
  const storage: PersistedQueriesStorage = {
    getItem: async (key) => items.get(key) ?? null,
    setItem: async (key, value) => {
      items.set(key, value);
    },
    removeItem: async (key) => {
      items.delete(key);
    },
  };
  return { items, storage };
}

const REPORTS = [{ id: "fixture:account-1", fetchedAt: "2026-11-20T10:00:00.000Z" }];

describe("persisted queries (the app's own device cache)", () => {
  it("brings a `meta.persist` query back after a restart, with no host", async () => {
    const { storage } = memoryStorage();
    const before = new PersistedQueryClient();
    const persisted = createPersistedQueries(storage, { debounceMs: 10 });
    persisted.track(before);
    await before.fetchQuery({
      queryKey: ["usage", "host-a", "reports"],
      queryFn: async () => REPORTS,
      meta: { persist: true },
    });
    await before.fetchQuery({
      queryKey: ["usage", "host-a", "agent", "a1"],
      queryFn: async () => [],
    });
    await persisted.flush();

    const after = new PersistedQueryClient();
    await createPersistedQueries(storage).restore(after);
    expect(after.getQueryData(["usage", "host-a", "reports"])).toEqual(REPORTS);
    // Only queries that opt in are kept.
    expect(after.getQueryData(["usage", "host-a", "agent", "a1"])).toBeUndefined();
  });

  it("keeps a restored query that no screen observes (no 5 min garbage collection)", async () => {
    const { storage } = memoryStorage();
    const before = new PersistedQueryClient();
    const persisted = createPersistedQueries(storage, { debounceMs: 10 });
    persisted.track(before);
    await before.fetchQuery({
      queryKey: ["usage", "host-a", "reports"],
      queryFn: async () => REPORTS,
      meta: { persist: true },
    });
    await persisted.flush();

    const after = new PersistedQueryClient();
    const restored = createPersistedQueries(storage, { debounceMs: 10 });
    restored.track(after);
    await restored.restore(after);
    const query = after.getQueryCache().find({ queryKey: ["usage", "host-a", "reports"] });
    expect(query?.gcTime).toBe(Infinity);
    expect(query?.state.data).toEqual(REPORTS);
  });

  it("keeps the data of a query whose refetch failed (no connection)", async () => {
    const { storage } = memoryStorage();
    const before = new PersistedQueryClient({ defaultOptions: { queries: { retry: false } } });
    const persisted = createPersistedQueries(storage, { debounceMs: 10 });
    persisted.track(before);
    const queryKey = ["usage", "host-a", "reports"];
    const meta = { persist: true };
    await before.fetchQuery({ queryKey, queryFn: async () => REPORTS, meta });
    const refetch = before.fetchQuery({
      queryKey,
      queryFn: async () => Promise.reject(new Error("offline")),
      meta,
    });
    await expect(refetch).rejects.toThrow("offline");
    await persisted.flush();

    const after = new PersistedQueryClient();
    await createPersistedQueries(storage).restore(after);
    expect(after.getQueryData(queryKey)).toEqual(REPORTS);
    // The failure was the last session's: this one starts from good data.
    expect(after.getQueryState(queryKey)).toMatchObject({ status: "success", error: null });
  });

  it("does not replace data fetched before the stored copy was read", async () => {
    const { storage } = memoryStorage();
    const before = new PersistedQueryClient();
    const persisted = createPersistedQueries(storage, { debounceMs: 10 });
    persisted.track(before);
    await before.fetchQuery({
      queryKey: ["usage", "host-a", "reports"],
      queryFn: async () => REPORTS,
      meta: { persist: true },
    });
    await persisted.flush();

    const after = new PersistedQueryClient();
    const fresh = [{ id: "fixture:account-1", fetchedAt: "2026-11-20T11:00:00.000Z" }];
    await after.fetchQuery({
      queryKey: ["usage", "host-a", "reports"],
      queryFn: async () => fresh,
      meta: { persist: true },
    });
    await createPersistedQueries(storage).restore(after);
    expect(after.getQueryData(["usage", "host-a", "reports"])).toEqual(fresh);
  });

  it("over the byte limit leaves the largest out and says so", async () => {
    const { items, storage } = memoryStorage();
    const client = new PersistedQueryClient();
    const persisted = createPersistedQueries(storage, {
      debounceMs: 10,
      maxBytes: 1_000,
      key: "k",
    });
    persisted.track(client);
    await client.fetchQuery({
      queryKey: ["small"],
      queryFn: async () => "s",
      meta: { persist: true },
    });
    await client.fetchQuery({
      queryKey: ["big"],
      queryFn: async () => "b".repeat(2_000),
      meta: { persist: true },
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      await persisted.flush();
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn.mock.calls[0]?.[1]).toEqual(['["big"]']);
    } finally {
      warn.mockRestore();
    }
    const kept = JSON.parse(items.get("k") ?? "{}") as { queries: Array<{ queryKey: unknown }> };
    expect(kept.queries.map((query) => query.queryKey)).toEqual([["small"]]);
  });

  it("ignores an unreadable stored copy", async () => {
    const { items, storage } = memoryStorage();
    items.set("k", "{not json");
    const client = new QueryClient();
    await expect(createPersistedQueries(storage, { key: "k" }).restore(client)).resolves.toBe(
      undefined,
    );
    expect(client.getQueryCache().getAll()).toEqual([]);
  });
});

describe("persisted queries write timing (offline-save)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  const KEY = ["usage", "host-a", "reports"];

  it("writes a query with no saved copy on the next tick, later changes after the debounce", async () => {
    const { storage, items } = memoryStorage();
    const client = new PersistedQueryClient();
    const persisted = createPersistedQueries(storage, { debounceMs: 2_000 });
    persisted.track(client);
    client.getQueryCache().build(client, { queryKey: KEY, meta: { persist: true } });
    client.setQueryData(KEY, REPORTS);
    await vi.advanceTimersByTimeAsync(5);
    expect(items.size).toBe(1);

    const setItem = vi.spyOn(storage, "setItem");
    client.setQueryData(KEY, [...REPORTS, { id: "fixture:account-2", fetchedAt: "x" }]);
    await vi.advanceTimersByTimeAsync(1_900);
    expect(setItem).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(200);
    expect(setItem).toHaveBeenCalledTimes(1);
  });

  it("a query restored from the device is batched, not rewritten at once", async () => {
    const { storage } = memoryStorage();
    const before = new PersistedQueryClient();
    const first = createPersistedQueries(storage, { debounceMs: 2_000 });
    first.track(before);
    before.getQueryCache().build(before, { queryKey: KEY, meta: { persist: true } });
    before.setQueryData(KEY, REPORTS);
    await first.flush();
    await vi.advanceTimersByTimeAsync(5);

    const client = new PersistedQueryClient();
    const persisted = createPersistedQueries(storage, { debounceMs: 2_000 });
    await persisted.restore(client);
    persisted.track(client);
    const setItem = vi.spyOn(storage, "setItem");
    client.setQueryData(KEY, []);
    await vi.advanceTimersByTimeAsync(100);
    expect(setItem).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(setItem).toHaveBeenCalledTimes(1);
  });
});

describe("persisted queries flush at page hide (offline-save)", () => {
  it("writes a batched change before flush returns", async () => {
    vi.useFakeTimers();
    const { storage } = memoryStorage();
    const client = new PersistedQueryClient();
    const persisted = createPersistedQueries(storage, { debounceMs: 2_000 });
    persisted.track(client);
    const key = ["usage", "host-a", "reports"];
    client.getQueryCache().build(client, { queryKey: key, meta: { persist: true } });
    client.setQueryData(key, REPORTS);
    await vi.advanceTimersByTimeAsync(5);
    client.setQueryData(key, []);
    const setItem = vi.spyOn(storage, "setItem");
    void persisted.flush();
    expect(setItem).toHaveBeenCalledTimes(1);
    vi.useRealTimers();
  });
});
