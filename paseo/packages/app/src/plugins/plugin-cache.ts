/**
 * Plugin cache (2026-10-11: "on the desktop app, i have to wait for the plugin to load").
 *
 * Per host, the app keeps each plugin's last client bundle (with the hash the daemon gave it) and
 * the plugin queries that opt in with `meta: { persist: true }`. At start the app installs them
 * before the host connects, so plugin UI (bots sidebar, phone home) shows the last known state at
 * once; the live catalog then confirms or replaces them. On connect the app sends the hashes it
 * has, and a current daemon resends only bundles that changed (pluginBundleCache).
 *
 * Storage keys, all under `paseo:plugin-cache:v1:<serverId>`:
 * - `…`                    the host's catalog: plugin ids, bundle hashes and requirements;
 * - `…:bundle:<pluginId>`  `{ hash, clientBundle }`, rewritten only when the bundle changes;
 * - `…:queries:<pluginId>` the plugin's persisted queries (TanStack dehydrated state): a query the
 *   device has no copy of yet is written on the next tick, later changes are debounced
 *   (runtime/save-schedule.ts).
 *
 * A plugin missing from a live catalog (it failed to load, crashed, or was not loaded yet after a
 * daemon restart) keeps its bundle and queries; the index lists it under `absent` with the time it
 * went missing, and they are dropped only once it has been missing for `absentGraceMs` (7 days).
 * Deleting them at once made its return fetch the bundle and every bot avatar again
 * (avatar-reload, 2026-11-18).
 */
import {
  dehydrate,
  QueryClient,
  type DefaultedQueryObserverOptions,
  type DefaultError,
  type DehydratedState,
  type Query,
  type QueryKey,
  type QueryObserverOptions,
} from "@tanstack/react-query";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { z } from "zod";
import { createSaveSchedule, type SaveSchedule } from "@/runtime/save-schedule";

export type CatalogPlugin = Awaited<ReturnType<DaemonClient["getPluginCatalog"]>>[number];

export interface CachedPlugin {
  entry: CatalogPlugin;
  /** Persisted queries to start from; null when none were kept. */
  queries: DehydratedState | null;
}

export interface CachedHost {
  serverId: string;
  savedAt: number;
  plugins: CachedPlugin[];
}

export interface PluginCacheStorage {
  getItem(key: string): Promise<string | null>;
  setItem(key: string, value: string): Promise<void>;
  removeItem(key: string): Promise<void>;
}

export interface TrackedPlugin {
  id: string;
  queryClient: QueryClient;
  lifetime: AbortController;
}

const PREFIX = "paseo:plugin-cache:v1";
export const pluginCacheKey = (serverId: string) => `${PREFIX}:${serverId}`;
const bundleKey = (serverId: string, pluginId: string) =>
  `${pluginCacheKey(serverId)}:bundle:${pluginId}`;
const queriesKey = (serverId: string, pluginId: string) =>
  `${pluginCacheKey(serverId)}:queries:${pluginId}`;
/** Where a plugin's persisted queries are kept (read by the Live Activity for the bots' avatars). */
export const pluginQueriesKey = queriesKey;

const IndexSchema = z.object({
  version: z.literal(1),
  serverId: z.string(),
  savedAt: z.number(),
  plugins: z.array(
    z.object({
      id: z.string(),
      hash: z.string().nullable(),
      requirements: z.object({ paseo: z.string().optional() }).optional(),
    }),
  ),
  /** Plugins missing from the last live catalogs, kept until `absentGraceMs` after `since`. */
  absent: z
    .array(
      z.object({
        id: z.string(),
        hash: z.string().nullable(),
        since: z.number(),
      }),
    )
    .optional(),
});
type CacheIndex = z.infer<typeof IndexSchema>;

const BundleSchema = z.object({
  hash: z.string().nullable(),
  clientBundle: z.string().min(1),
});
/** What `hydrate` reads of a query: an entry without it would make the plugin's install fail. */
const DehydratedSchema = z.object({
  queries: z.array(
    z
      .object({
        queryKey: z.array(z.unknown()),
        queryHash: z.string(),
        state: z.object({}).passthrough(),
      })
      .passthrough(),
  ),
  mutations: z.array(z.unknown()),
});

/**
 * Plugin queries opt in with `meta: { persist: true }`; whatever data one holds is kept. A refetch
 * that failed (no connection) leaves the data in place, so it stays on the device too: without it
 * the next write dropped the copy an offline start needs.
 */
export function shouldPersistQuery(query: Pick<Query, "meta" | "state">): boolean {
  return query.meta?.persist === true && query.state.data !== undefined;
}

/**
 * A query client whose persisted queries are a device cache (a plugin's, or the app's own: see
 * data/query-client.ts), so they are never garbage-collected (unless the query sets its own
 * `gcTime`): with TanStack's default 5 min, a screen left off for 5 minutes (the phone home while
 * a chat is open) lost its data, the device copy was rewritten without it, and the next visit or
 * cold start fetched it again (avatar-reload, 2026-10-12). Other queries keep the default.
 */
export class PersistedQueryClient extends QueryClient {
  override defaultQueryOptions<
    TQueryFnData = unknown,
    TError = DefaultError,
    TData = TQueryFnData,
    TQueryData = TQueryFnData,
    TQueryKey extends QueryKey = QueryKey,
    TPageParam = never,
  >(
    options:
      | QueryObserverOptions<TQueryFnData, TError, TData, TQueryData, TQueryKey, TPageParam>
      | DefaultedQueryObserverOptions<TQueryFnData, TError, TData, TQueryData, TQueryKey>,
  ): DefaultedQueryObserverOptions<TQueryFnData, TError, TData, TQueryData, TQueryKey> {
    if (options._defaulted)
      return options as DefaultedQueryObserverOptions<
        TQueryFnData,
        TError,
        TData,
        TQueryData,
        TQueryKey
      >;
    const defaulted = super.defaultQueryOptions(options);
    if (defaulted.meta?.persist === true && defaulted.gcTime === undefined) {
      defaulted.gcTime = Infinity;
    }
    return defaulted;
  }
}

export function createPluginQueryClient(): QueryClient {
  return new PersistedQueryClient();
}

export function dehydratePersisted(client: QueryClient): DehydratedState {
  const state = dehydrate(client, {
    shouldDehydrateQuery: shouldPersistQuery,
    shouldDehydrateMutation: () => false,
  });
  return { ...state, queries: state.queries.map(withoutError) };
}

/** A failed refetch belongs to this session: the next one starts from the data. */
function withoutError(query: DehydratedState["queries"][number]): typeof query {
  if (query.state.status !== "error") return query;
  const state: typeof query.state = {
    ...query.state,
    status: "success",
    error: null,
    fetchFailureCount: 0,
    fetchFailureReason: null,
  };
  return { ...query, state };
}

/**
 * The persisted queries trimmed to `maxBytes` of JSON: the largest go first, so one big entry
 * (a bot avatar is up to 512 KB) does not cost the plugin its whole device cache. `trimmed` lists
 * the keys of the queries left out, so the caller can say so (a trimmed query is blank offline).
 */
export function trimPersisted(
  state: DehydratedState,
  maxBytes: number,
): { state: DehydratedState; trimmed: QueryKey[] } {
  if (JSON.stringify(state).length <= maxBytes) return { state, trimmed: [] };
  const sized = state.queries.map((query) => ({
    query,
    size: JSON.stringify(query).length,
  }));
  const dropped = new Set<(typeof sized)[number]["query"]>();
  let total = JSON.stringify({ ...state, queries: [] }).length + sized.length;
  for (const { size } of sized) total += size;
  for (const entry of [...sized].sort((a, b) => b.size - a.size)) {
    if (total <= maxBytes) break;
    dropped.add(entry.query);
    total -= entry.size + 1;
  }
  return {
    state: { ...state, queries: state.queries.filter((query) => !dropped.has(query)) },
    trimmed: [...dropped].map((query) => query.queryKey),
  };
}

/** Says that a device cache left queries out (G10: trims were silent). */
export function logTrim(cache: string, trimmed: readonly QueryKey[], maxBytes: number): void {
  if (trimmed.length === 0) return;
  console.warn(
    `[${cache}] persisted queries over ${maxBytes} bytes: left out the ${trimmed.length} largest`,
    trimmed.map((key) => JSON.stringify(key).slice(0, 120)),
  );
}

function parseJson<T>(raw: string | null, schema: z.ZodType<T>): T | null {
  if (!raw) return null;
  try {
    const parsed = schema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

interface KnownBundle {
  hash: string | null;
  clientBundle: string;
}

const ABSENT_GRACE_MS = 7 * 24 * 60 * 60 * 1000;

export function createPluginCache(
  storage: PluginCacheStorage,
  options: {
    debounceMs?: number;
    now?: () => number;
    maxQueryBytes?: number;
    absentGraceMs?: number;
  } = {},
) {
  const debounceMs = options.debounceMs ?? 2_000;
  const absentGraceMs = options.absentGraceMs ?? ABSENT_GRACE_MS;
  const now = options.now ?? Date.now;
  const maxQueryBytes = options.maxQueryBytes ?? 1_000_000;
  /** Bundles the app has per host (from storage, then from live catalogs), by plugin id. */
  const bundles = new Map<string, Map<string, KnownBundle>>();
  const loads = new Map<string, Promise<CachedHost | null>>();
  const writtenQueries = new Map<string, string>();
  /** Per stored queries key: when its next write runs, and which queries it already holds. */
  const schedules = new Map<string, SaveSchedule>();
  /** Per stored queries key: the write of the plugin instance tracked under it. */
  const writers = new Map<string, () => Promise<void>>();
  const tracked = new Map<string, Map<string, TrackedPlugin>>();
  /** Per host: when each plugin missing from the live catalog went missing, by plugin id. */
  const absentSince = new Map<string, Map<string, number>>();
  /** Queries left out of written device copies by the byte limit, since start (G10). */
  let trims = 0;

  const hostBundles = (serverId: string) => {
    let byId = bundles.get(serverId);
    if (!byId) {
      byId = new Map();
      bundles.set(serverId, byId);
    }
    return byId;
  };
  const quietly = (work: Promise<unknown>) => work.then(() => undefined).catch(() => undefined);
  const scheduleFor = (key: string) => {
    let schedule = schedules.get(key);
    if (!schedule) {
      schedule = createSaveSchedule(() => writers.get(key)?.(), debounceMs);
      schedules.set(key, schedule);
    }
    return schedule;
  };
  /** Queries already in a stored copy: their changes are batched, not written at once. */
  const markSaved = (key: string, state: { queries: unknown[] } | null) => {
    if (!state) return;
    const schedule = scheduleFor(key);
    for (const query of state.queries) {
      const hash = (query as { queryHash?: unknown }).queryHash;
      if (typeof hash === "string") schedule.markSaved(hash);
    }
  };

  async function read(serverId: string): Promise<CachedHost | null> {
    const index = parseJson(await storage.getItem(pluginCacheKey(serverId)), IndexSchema);
    if (!index || index.serverId !== serverId) return null;
    const plugins = await Promise.all(
      index.plugins.map(async (plugin): Promise<CachedPlugin | null> => {
        const [rawBundle, rawQueries] = await Promise.all([
          storage.getItem(bundleKey(serverId, plugin.id)),
          storage.getItem(queriesKey(serverId, plugin.id)),
        ]);
        const bundle = parseJson(rawBundle, BundleSchema);
        // A bundle written for another catalog (an interrupted save) is not used.
        if (!bundle || bundle.hash !== plugin.hash) return null;
        const queries = parseJson(rawQueries, DehydratedSchema) as DehydratedState | null;
        markSaved(queriesKey(serverId, plugin.id), queries);
        if (!hostBundles(serverId).has(plugin.id)) {
          hostBundles(serverId).set(plugin.id, {
            hash: plugin.hash,
            clientBundle: bundle.clientBundle,
          });
        }
        return {
          entry: {
            id: plugin.id,
            clientBundle: bundle.clientBundle,
            ...(plugin.requirements ? { requirements: plugin.requirements } : {}),
            ...(plugin.hash ? { clientBundleHash: plugin.hash } : {}),
          },
          queries,
        };
      }),
    );
    await Promise.all((index.absent ?? []).map((plugin) => readAbsent(serverId, plugin)));
    const kept = plugins.filter((plugin): plugin is CachedPlugin => plugin !== null);
    return kept.length > 0 ? { serverId, savedAt: index.savedAt, plugins: kept } : null;
  }

  /** An absent plugin: its bundle stays known (sent as a hash). */
  async function readAbsent(
    serverId: string,
    plugin: { id: string; hash: string | null; since: number },
  ): Promise<void> {
    const bundle = parseJson(await storage.getItem(bundleKey(serverId, plugin.id)), BundleSchema);
    if (!bundle || bundle.hash !== plugin.hash) return;
    hostBundles(serverId).set(plugin.id, {
      hash: plugin.hash,
      clientBundle: bundle.clientBundle,
    });
    let since = absentSince.get(serverId);
    if (!since) absentSince.set(serverId, (since = new Map()));
    since.set(plugin.id, plugin.since);
  }

  function writeQueries(serverId: string, plugin: TrackedPlugin): Promise<void> {
    const key = queriesKey(serverId, plugin.id);
    schedules.get(key)?.cancel();
    if (plugin.lifetime.signal.aborted) return Promise.resolve();
    const { state, trimmed } = trimPersisted(dehydratePersisted(plugin.queryClient), maxQueryBytes);
    const json = JSON.stringify(state);
    markSaved(key, state);
    if (writtenQueries.get(key) === json) return Promise.resolve();
    writtenQueries.set(key, json);
    if (trimmed.length > 0) {
      trims += trimmed.length;
      logTrim(`plugin-cache ${plugin.id}`, trimmed, maxQueryBytes);
    }
    if (state.queries.length === 0 || json.length > maxQueryBytes) {
      return quietly(storage.removeItem(key));
    }
    return quietly(storage.setItem(key, json));
  }

  return {
    /** The host's cached plugins, read once per host (later calls share the first read). */
    load(serverId: string): Promise<CachedHost | null> {
      let load = loads.get(serverId);
      if (!load) {
        load = read(serverId).catch(() => null);
        loads.set(serverId, load);
      }
      return load;
    },

    /** What to send as `knownBundles`: every bundle the app has for the host with a daemon hash. */
    knownBundles(serverId: string): Array<{ id: string; hash: string }> {
      return [...(bundles.get(serverId) ?? new Map<string, KnownBundle>())].flatMap(
        ([id, bundle]) => (bundle.hash ? [{ id, hash: bundle.hash }] : []),
      );
    },

    /**
     * Fills `clientBundleUnchanged` entries from the bundles the app has. `missing` lists plugins
     * the daemon called unchanged but whose bundle the app no longer has (ask again without hashes).
     */
    resolve(
      serverId: string,
      catalog: readonly CatalogPlugin[],
    ): { catalog: CatalogPlugin[]; missing: string[] } {
      const missing: string[] = [];
      const resolved = catalog.map((entry) => {
        if (!entry.clientBundleUnchanged) return entry;
        const known = bundles.get(serverId)?.get(entry.id);
        if (!known || known.hash !== entry.clientBundleHash) {
          missing.push(entry.id);
          return entry;
        }
        const { clientBundleUnchanged: _unchanged, ...rest } = entry;
        return { ...rest, clientBundle: known.clientBundle };
      });
      return { catalog: resolved, missing };
    },

    /** Drops a plugin's bundle (it failed to evaluate), so the next request asks for it in full. */
    forget(serverId: string, pluginId: string): Promise<void> {
      bundles.get(serverId)?.delete(pluginId);
      return quietly(storage.removeItem(bundleKey(serverId, pluginId)));
    },

    /**
     * What the device holds for the plugins of a live catalog that are not installed, so their
     * install starts from it: `track` writes over the stored copy at once. Read by plugin id, not
     * through the index or the bundle: the copy is good although the start-up restore was cancelled,
     * the cached bundle failed to load, or the app was killed while a new bundle was being saved.
     */
    async storedQueries(
      serverId: string,
      catalog: readonly CatalogPlugin[],
    ): Promise<ReadonlyMap<string, DehydratedState>> {
      const found = new Map<string, DehydratedState>();
      await Promise.all(
        catalog.map(async ({ id }) => {
          if (tracked.get(serverId)?.has(id)) return;
          const key = queriesKey(serverId, id);
          const raw = await storage.getItem(key).catch(() => null);
          const queries = parseJson(raw, DehydratedSchema) as DehydratedState | null;
          if (!queries) return;
          markSaved(key, queries);
          found.set(id, queries);
        }),
      );
      return found;
    },

    /**
     * Keeps a live (resolved) catalog: bundles that changed, then the host's index. A plugin
     * missing from it is kept as absent, and dropped once it has been missing for the grace period.
     */
    async saveCatalog(serverId: string, catalog: readonly CatalogPlugin[]): Promise<void> {
      const byId = hostBundles(serverId);
      const live = catalog.filter((entry) => entry.clientBundle && !entry.clientBundleUnchanged);
      let since = absentSince.get(serverId);
      if (!since) absentSince.set(serverId, (since = new Map()));
      const at = now();
      for (const [id] of byId) {
        if (live.some((entry) => entry.id === id)) {
          since.delete(id);
          continue;
        }
        const missingSince = since.get(id) ?? at;
        since.set(id, missingSince);
        if (at - missingSince < absentGraceMs) continue;
        byId.delete(id);
        since.delete(id);
        await quietly(storage.removeItem(bundleKey(serverId, id)));
        await quietly(storage.removeItem(queriesKey(serverId, id)));
        schedules.delete(queriesKey(serverId, id));
      }
      for (const entry of live) {
        const hash = entry.clientBundleHash ?? null;
        const known = byId.get(entry.id);
        if (known && known.hash === hash && known.clientBundle === entry.clientBundle) continue;
        byId.set(entry.id, { hash, clientBundle: entry.clientBundle });
        await quietly(
          storage.setItem(
            bundleKey(serverId, entry.id),
            JSON.stringify({ hash, clientBundle: entry.clientBundle }),
          ),
        );
      }
      const absent = [...since].flatMap(([id, missingSince]) => {
        const known = byId.get(id);
        return known ? [{ id, hash: known.hash, since: missingSince }] : [];
      });
      const index: CacheIndex = {
        version: 1,
        serverId,
        savedAt: at,
        plugins: live.map((entry) => {
          const plugin: CacheIndex["plugins"][number] = {
            id: entry.id,
            hash: entry.clientBundleHash ?? null,
          };
          if (entry.requirements) plugin.requirements = entry.requirements;
          return plugin;
        }),
        ...(absent.length > 0 ? { absent } : {}),
      };
      await quietly(storage.setItem(pluginCacheKey(serverId), JSON.stringify(index)));
    },

    /**
     * Keeps these installed plugins' persisted queries until each plugin's lifetime ends: written
     * now (unless `stored`: they were just installed from the device copy), on the next tick when a
     * query the device has no copy of gets data (a screen opened just before the app closes), and
     * debounced after any other change. Call it as soon as a plugin is installed: `flush` covers
     * tracked plugins only. A plugin already tracked is left as it is.
     */
    track(
      serverId: string,
      plugins: readonly TrackedPlugin[],
      from: { stored?: boolean } = {},
    ): Promise<void> {
      const byId = tracked.get(serverId) ?? new Map<string, TrackedPlugin>();
      tracked.set(serverId, byId);
      const writes: Promise<void>[] = [];
      for (const plugin of plugins) {
        if (byId.get(plugin.id) === plugin) continue;
        byId.set(plugin.id, plugin);
        const key = queriesKey(serverId, plugin.id);
        const write = () => writeQueries(serverId, plugin);
        writers.set(key, write);
        const schedule = scheduleFor(key);
        const unsubscribe = plugin.queryClient.getQueryCache().subscribe((event) => {
          if (plugin.lifetime.signal.aborted) return;
          if (event.type !== "updated" && event.type !== "added" && event.type !== "removed")
            return;
          if (event.query.meta?.persist !== true) return;
          if (shouldPersistQuery(event.query) && schedule.firstCopy(event.query.queryHash))
            schedule.soon();
          else schedule.later();
        });
        plugin.lifetime.signal.addEventListener(
          "abort",
          () => {
            unsubscribe();
            if (byId.get(plugin.id) === plugin) byId.delete(plugin.id);
            if (writers.get(key) === write) {
              writers.delete(key);
              schedule.cancel();
            }
          },
          { once: true },
        );
        if (!from.stored) writes.push(writeQueries(serverId, plugin));
      }
      return Promise.all(writes).then(() => undefined);
    },

    /** How many queries the byte limit has left out of written device copies since start. */
    trimCount(): number {
      return trims;
    },

    /** Writes pending query changes now (tests, app going to the background). */
    async flush(): Promise<void> {
      const pending: Promise<void>[] = [];
      for (const [serverId, byId] of tracked) {
        for (const plugin of byId.values()) {
          const schedule = schedules.get(queriesKey(serverId, plugin.id));
          if (!schedule?.scheduled()) continue;
          schedule.cancel();
          pending.push(writeQueries(serverId, plugin));
        }
      }
      await Promise.all(pending);
    },
  };
}

export type PluginCache = ReturnType<typeof createPluginCache>;
