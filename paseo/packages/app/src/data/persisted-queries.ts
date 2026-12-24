/**
 * The app's own device-cached queries (DI1 G4: usage was blank offline and on a cold start).
 *
 * Same rule as plugin queries (plugins/plugin-cache.ts): a query opts in with
 * `meta: { persist: true }`, the data it holds is kept, the largest entries are left out above
 * the byte limit (and that is logged), a query the device has no copy of yet is written on the
 * next tick and other changes are debounced (runtime/save-schedule.ts). All of it is one JSON value
 * under one key. At start the app hydrates it before the hosts answer; TanStack's `hydrate` never
 * replaces data newer than the stored copy, so a fetch that already landed wins.
 */
import { hydrate, type QueryClient } from "@tanstack/react-query";
import { z } from "zod";
import {
  dehydratePersisted,
  logTrim,
  shouldPersistQuery,
  trimPersisted,
} from "@/plugins/plugin-cache";
import { createSaveSchedule } from "@/runtime/save-schedule";

export const PERSISTED_QUERIES_KEY = "paseo:query-cache:v1";

export interface PersistedQueriesStorage {
  getItem(key: string): Promise<string | null>;
  setItem(key: string, value: string): Promise<void>;
  removeItem(key: string): Promise<void>;
}

const DehydratedSchema = z.object({
  queries: z.array(z.unknown()),
  mutations: z.array(z.unknown()),
});

export function createPersistedQueries(
  storage: PersistedQueriesStorage,
  options: { debounceMs?: number; maxBytes?: number; key?: string } = {},
) {
  const debounceMs = options.debounceMs ?? 2_000;
  const maxBytes = options.maxBytes ?? 512_000;
  const key = options.key ?? PERSISTED_QUERIES_KEY;
  let written: string | null = null;
  let tracked: QueryClient | null = null;

  const quietly = (work: Promise<unknown>) => work.then(() => undefined).catch(() => undefined);

  const saves = createSaveSchedule(() => write(), debounceMs);
  const markSaved = (queries: readonly unknown[]) => {
    for (const query of queries) {
      const hash = (query as { queryHash?: unknown }).queryHash;
      if (typeof hash === "string") saves.markSaved(hash);
    }
  };

  function write(): Promise<void> {
    saves.cancel();
    if (!tracked) return Promise.resolve();
    const { state, trimmed } = trimPersisted(dehydratePersisted(tracked), maxBytes);
    logTrim("query-cache", trimmed, maxBytes);
    const json = JSON.stringify(state);
    markSaved(state.queries);
    if (json === written) return Promise.resolve();
    written = json;
    if (state.queries.length === 0) return quietly(storage.removeItem(key));
    return quietly(storage.setItem(key, json));
  }

  return {
    /** Puts the stored queries into `client`; a missing or unreadable copy is ignored. */
    async restore(client: QueryClient): Promise<void> {
      let raw: string | null = null;
      try {
        raw = await storage.getItem(key);
      } catch {
        return;
      }
      if (!raw) return;
      try {
        const parsed = DehydratedSchema.safeParse(JSON.parse(raw));
        if (!parsed.success) return;
        written ??= raw;
        markSaved(parsed.data.queries);
        hydrate(client, parsed.data as Parameters<typeof hydrate>[1]);
      } catch {
        // A copy from another shape: the next write replaces it.
      }
    },

    /**
     * Writes `client`'s persisted queries whenever one of them changes: on the next tick for a
     * query the device has no copy of yet, debounced otherwise.
     */
    track(client: QueryClient): () => void {
      tracked = client;
      const unsubscribe = client.getQueryCache().subscribe((event) => {
        if (event.type !== "updated" && event.type !== "added" && event.type !== "removed") return;
        if (event.query.meta?.persist !== true) return;
        if (shouldPersistQuery(event.query) && saves.firstCopy(event.query.queryHash)) saves.soon();
        else saves.later();
      });
      return () => {
        unsubscribe();
        saves.cancel();
        if (tracked === client) tracked = null;
      };
    },

    /** Writes a pending change now (tests, app going to the background). */
    flush(): Promise<void> {
      return saves.flush();
    },
  };
}
