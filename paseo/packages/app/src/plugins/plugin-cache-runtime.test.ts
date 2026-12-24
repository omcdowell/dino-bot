import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createPluginCache, pluginCacheKey, type PluginCacheStorage } from "./plugin-cache";
import { createHostClientForwarder } from "./host-client-forwarder";
import { restoreCachedPlugins, syncLiveCatalog } from "./plugin-cache-runtime";
import { PluginRegistry } from "./registry";

vi.mock("@react-native-async-storage/async-storage", () => ({
  default: { getItem: async () => null, setItem: async () => {}, removeItem: async () => {} },
}));
vi.mock("./navigation", () => ({ createPluginNavigation: () => ({}) }));

const audio = { play: async () => 0 };

function createRegistry() {
  return new PluginRegistry({
    version: "0.8.0",
    createRuntime: () =>
      ({
        paseo: { dispose: async () => {} },
        rpc: async () => undefined,
        openSurface: () => undefined,
        openPanel: () => undefined,
        addComposerPill: () => ({ update() {}, remove() {} }),
        addHeaderButton: () => ({ update() {}, remove() {} }),
      }) as never,
  });
}

function bundle(marker: string): string {
  return `(function() { return { default: function(plugin) {
    plugin.addSurface("main", function() { return ${JSON.stringify(marker)}; });
    globalThis.__evaluations = (globalThis.__evaluations || 0) + 1;
    return function() {};
  } }; })`;
}

function memoryStorage() {
  const items = new Map<string, string>();
  const storage: PluginCacheStorage = {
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

type Request = { knownBundles?: Array<{ id: string; hash: string }> } | undefined;

/** A daemon with the bots plugin; `hashes: false` is a daemon from before the plugin cache. */
function fakeDaemon(options: { hashes: boolean; bundle: string }) {
  const requests: Request[] = [];
  const answers: Array<Array<{ id: string; clientBundle: string }>> = [];
  /** `loaded: false`: bots is missing from the catalog (failed to load, or not loaded yet). */
  const state = { bundle: options.bundle, loaded: true };
  const client = {
    async getPluginCatalog(request?: Request) {
      requests.push(request);
      if (!state.loaded) {
        answers.push([]);
        return [];
      }
      const hash = `h${state.bundle.length}-${state.bundle.slice(-40, -20).replace(/\W/g, "")}`;
      const entry = { id: "bots", clientBundle: state.bundle, requirements: { paseo: ">=0.8.0" } };
      let answer: Array<Record<string, unknown>>;
      if (!options.hashes || !request?.knownBundles) answer = [entry];
      else if (request.knownBundles.some((known) => known.id === "bots" && known.hash === hash)) {
        answer = [
          { ...entry, clientBundle: "", clientBundleHash: hash, clientBundleUnchanged: true },
        ];
      } else answer = [{ ...entry, clientBundleHash: hash }];
      answers.push(answer as Array<{ id: string; clientBundle: string }>);
      return answer;
    },
    async invokePluginRpc() {
      return "live";
    },
  } as unknown as DaemonClient;
  return { client, requests, answers, state };
}

const bundleBytes = (answer: Array<{ clientBundle: string }> | undefined) =>
  (answer ?? []).reduce((sum, entry) => sum + entry.clientBundle.length, 0);

async function startApp(input: {
  storage: PluginCacheStorage;
  daemon: ReturnType<typeof fakeDaemon>;
  connect?: boolean;
}) {
  const registry = createRegistry();
  const cache = createPluginCache(input.storage);
  const forwarder = createHostClientForwarder({ getClient: () => null, subscribe: () => () => {} });
  await restoreCachedPlugins({
    serverId: "host-a",
    client: forwarder,
    audio,
    registry,
    cache,
    isCancelled: () => false,
  });
  const beforeConnect = registry.getSnapshot().map((plugin) => [plugin.id, plugin.source]);
  if (input.connect !== false) {
    await syncLiveCatalog({
      serverId: "host-a",
      client: input.daemon.client,
      audio,
      registry,
      cache,
      isCancelled: () => false,
    });
  }
  return { registry, cache, beforeConnect };
}

afterEach(() => {
  Reflect.deleteProperty(globalThis, "__evaluations");
});

describe("plugin cache at start-up and on connect", () => {
  it("shows the cached plugin before the host answers, and the daemon does not resend its bundle", async () => {
    const { storage } = memoryStorage();
    const daemon = fakeDaemon({ hashes: true, bundle: bundle("one") });

    const first = await startApp({ storage, daemon });
    expect(first.beforeConnect).toEqual([]);
    expect(daemon.requests[0]).toEqual({ knownBundles: [] });
    expect(bundleBytes(daemon.answers[0])).toBe(bundle("one").length);

    Reflect.deleteProperty(globalThis, "__evaluations");
    const second = await startApp({ storage, daemon });
    expect(second.beforeConnect).toEqual([["bots", "cache"]]);
    expect(daemon.requests[1]?.knownBundles).toEqual([{ id: "bots", hash: expect.any(String) }]);
    expect(bundleBytes(daemon.answers[1])).toBe(0);
    const [plugin] = second.registry.getSnapshot();
    expect(plugin?.source).toBe("live");
    expect(Reflect.get(globalThis, "__evaluations")).toBe(1);
    await expect(plugin?.invoke("bots.list", {})).resolves.toBe("live");
  });

  it("installs a changed bundle when the host has a new one", async () => {
    const { storage } = memoryStorage();
    const daemon = fakeDaemon({ hashes: true, bundle: bundle("one") });
    await startApp({ storage, daemon });
    daemon.state.bundle = bundle("two-longer");

    const { registry } = await startApp({ storage, daemon });
    expect(bundleBytes(daemon.answers[1])).toBe(bundle("two-longer").length);
    expect(registry.getSnapshot()[0]?.clientBundle).toBe(bundle("two-longer"));
    const third = await startApp({ storage, daemon, connect: false });
    expect(third.registry.getSnapshot()[0]?.clientBundle).toBe(bundle("two-longer"));
  });

  it("works with a daemon from before the plugin cache: full bundles, cached start-up still shown", async () => {
    const { storage } = memoryStorage();
    const daemon = fakeDaemon({ hashes: false, bundle: bundle("one") });
    await startApp({ storage, daemon });
    const second = await startApp({ storage, daemon });
    expect(second.beforeConnect).toEqual([["bots", "cache"]]);
    expect(daemon.requests[1]).toEqual({ knownBundles: [] });
    expect(bundleBytes(daemon.answers[1])).toBe(bundle("one").length);
    expect(second.registry.getSnapshot().map((plugin) => plugin.source)).toEqual(["live"]);
  });

  it("falls back to the live bundle when the cached one fails to load", async () => {
    const { items, storage } = memoryStorage();
    const daemon = fakeDaemon({ hashes: true, bundle: bundle("one") });
    await startApp({ storage, daemon });
    // The stored bundle is broken, but its hash still claims the current one.
    const key = `${pluginCacheKey("host-a")}:bundle:bots`;
    const stored = JSON.parse(items.get(key) ?? "{}") as { hash: string };
    items.set(
      key,
      JSON.stringify({ hash: stored.hash, clientBundle: "(function() { throw 1; })" }),
    );

    const second = await startApp({ storage, daemon });
    expect(second.beforeConnect).toEqual([]);
    // The broken bundle was forgotten at start-up, so the daemon sends it in full.
    expect(daemon.requests[1]).toEqual({ knownBundles: [] });
    expect(second.registry.getSnapshot().map((plugin) => [plugin.id, plugin.source])).toEqual([
      ["bots", "live"],
    ]);
    expect(second.registry.getEvaluationError("host-a", "bots")).toBeUndefined();
  });

  it("asks again in full when an unchanged bundle is missing or fails to evaluate", async () => {
    const { items, storage } = memoryStorage();
    const daemon = fakeDaemon({ hashes: true, bundle: bundle("one") });
    await startApp({ storage, daemon });
    const key = `${pluginCacheKey("host-a")}:bundle:bots`;
    const stored = JSON.parse(items.get(key) ?? "{}") as { hash: string };
    items.set(
      key,
      JSON.stringify({ hash: stored.hash, clientBundle: "(function() { throw 1; })" }),
    );
    const registry = createRegistry();
    const cache = createPluginCache(storage);
    // Not restored (e.g. the host connected first): the live sync meets the broken bundle.
    await syncLiveCatalog({
      serverId: "host-a",
      client: daemon.client,
      audio,
      registry,
      cache,
      isCancelled: () => false,
    });
    expect(daemon.requests.slice(1).map((request) => request?.knownBundles?.length)).toEqual([
      1, 0,
    ]);
    expect(registry.getSnapshot().map((plugin) => plugin.source)).toEqual(["live"]);
    expect(registry.getEvaluationError("host-a", "bots")).toBeUndefined();
  });

  it("a plugin briefly missing from the catalog comes back with its data and bundle, no refetch", async () => {
    const { items, storage } = memoryStorage();
    const removed: string[] = [];
    const watching: PluginCacheStorage = {
      ...storage,
      removeItem: async (key) => {
        removed.push(key);
        await storage.removeItem(key);
      },
    };
    const daemon = fakeDaemon({ hashes: true, bundle: bundle("one") });
    const registry = createRegistry();
    const cache = createPluginCache(watching);
    const sync = () =>
      syncLiveCatalog({
        serverId: "host-a",
        client: daemon.client,
        audio,
        registry,
        cache,
        isCancelled: () => false,
      });
    await sync();
    const avatarCalls = { count: 0 };
    const avatar = {
      queryKey: ["bots", "avatar", "flint", "hash-1", "json"],
      queryFn: async () => {
        avatarCalls.count += 1;
        return { dataUri: null, svg: "<svg/>" };
      },
      meta: { persist: true },
      staleTime: Infinity,
    };
    await registry.getSnapshot()[0]?.queryClient.fetchQuery(avatar);
    await cache.flush();
    expect(avatarCalls.count).toBe(1);

    // bots fails to load (or the app asks before it has loaded after a daemon restart).
    removed.length = 0;
    daemon.state.loaded = false;
    await sync();
    expect(registry.getSnapshot()).toEqual([]);
    expect(items.has(`${pluginCacheKey("host-a")}:queries:bots`)).toBe(true);
    expect(items.has(`${pluginCacheKey("host-a")}:bundle:bots`)).toBe(true);

    // bots is back: unchanged bundle (no bytes), and the avatar is there without a call.
    daemon.state.loaded = true;
    await sync();
    expect(daemon.requests.at(-1)?.knownBundles).toEqual([
      { id: "bots", hash: expect.any(String) },
    ]);
    expect(bundleBytes(daemon.answers.at(-1))).toBe(0);
    const [back] = registry.getSnapshot();
    expect(back?.queryClient.getQueryData(avatar.queryKey)).toEqual({
      dataUri: null,
      svg: "<svg/>",
    });
    await back?.queryClient.fetchQuery(avatar);
    expect(avatarCalls.count).toBe(1);
    expect(removed).toEqual([]);
  });

  it("a plugin missing when the app last ran starts from its stored data when it comes back", async () => {
    const { storage } = memoryStorage();
    const daemon = fakeDaemon({ hashes: true, bundle: bundle("one") });
    const first = await startApp({ storage, daemon });
    await first.registry.getSnapshot()[0]?.queryClient.fetchQuery({
      queryKey: ["bots", "avatar", "flint", "hash-1", "json"],
      queryFn: async () => ({ dataUri: null, svg: "<svg/>" }),
      meta: { persist: true },
    });
    await first.cache.flush();

    daemon.state.loaded = false;
    const second = await startApp({ storage, daemon });
    expect(second.registry.getSnapshot()).toEqual([]);

    // A new app session: bots is still missing at start-up, then loads.
    const third = await startApp({ storage, daemon, connect: false });
    expect(third.beforeConnect).toEqual([]);
    daemon.state.loaded = true;
    await syncLiveCatalog({
      serverId: "host-a",
      client: daemon.client,
      audio,
      registry: third.registry,
      cache: third.cache,
      isCancelled: () => false,
    });
    expect(bundleBytes(daemon.answers.at(-1))).toBe(0);
    expect(
      third.registry
        .getSnapshot()[0]
        ?.queryClient.getQueryData(["bots", "avatar", "flint", "hash-1", "json"]),
    ).toEqual({ dataUri: null, svg: "<svg/>" });
  });
});

const threadKey = ["rooms", "thread-cache"];
const listKey = ["rooms", "list"];
const queriesKey = `${pluginCacheKey("host-a")}:queries:bots`;

/** One earlier session: the bots plugin and its (empty) shared thread cache are on the device. */
async function earlierSession(storage: PluginCacheStorage, daemon: ReturnType<typeof fakeDaemon>) {
  const { registry, cache } = await startApp({ storage, daemon });
  const client = registry.getSnapshot()[0]!.queryClient;
  for (const queryKey of [threadKey, listKey]) {
    await client.fetchQuery({ queryKey, queryFn: () => ({ v: "old" }), meta: { persist: true } });
  }
  await cache.flush();
}

/** A step that stays pending until `open()`. */
function gate() {
  let open!: () => void;
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { open, opened };
}

describe("what a plugin shows is saved from the moment it is installed (group-offline)", () => {
  it("saves a message that a cached plugin shows before the live catalog arrives", async () => {
    const { items, storage } = memoryStorage();
    const daemon = fakeDaemon({ hashes: true, bundle: bundle("one") });
    await earlierSession(storage, daemon);

    // The host is connected and answers the group's thread; its catalog answer is still to come.
    const { registry, cache } = await startApp({ storage, daemon, connect: false });
    registry.getSnapshot()[0]?.queryClient.setQueryData(threadKey, { v: "the message on screen" });
    void cache.flush();
    expect(items.get(queriesKey)).toContain("the message on screen");
  });

  it("saves a message shown while the live catalog is being stored", async () => {
    const { items, storage } = memoryStorage();
    const daemon = fakeDaemon({ hashes: true, bundle: bundle("one") });
    await earlierSession(storage, daemon);
    daemon.state.bundle = bundle("two-longer");

    const held = gate();
    const storing = gate();
    const registry = createRegistry();
    const cache = createPluginCache({
      ...storage,
      setItem: async (key, value) => {
        if (key.includes(":bundle:")) {
          storing.open();
          await held.opened;
        }
        await storage.setItem(key, value);
      },
    });
    const sync = syncLiveCatalog({
      serverId: "host-a",
      client: daemon.client,
      audio,
      registry,
      cache,
      isCancelled: () => false,
    });
    await storing.opened;
    const client = registry.getSnapshot()[0]!.queryClient;
    await client.fetchQuery({
      queryKey: threadKey,
      queryFn: () => ({ v: "the message on screen" }),
      meta: { persist: true },
    });
    void cache.flush();
    const saved = items.get(queriesKey);
    held.open();
    await sync;
    expect(saved).toContain("the message on screen");
  });

  it("keeps the saved group list when a refetch fails with no connection", async () => {
    const { items, storage } = memoryStorage();
    const daemon = fakeDaemon({ hashes: true, bundle: bundle("one") });
    await earlierSession(storage, daemon);

    const { registry, cache } = await startApp({ storage, daemon });
    const client = registry.getSnapshot()[0]!.queryClient;
    await client
      .fetchQuery({
        queryKey: listKey,
        queryFn: () => Promise.reject(new Error("offline")),
        meta: { persist: true },
        retry: false,
      })
      .catch(() => undefined);
    expect(client.getQueryState(listKey)?.status).toBe("error");
    client.setQueryData(threadKey, { v: "new" });
    await cache.flush();
    expect(items.get(queriesKey)).toContain('["rooms","list"]');

    // The next start shows it as data, not as the error of the session before.
    const next = await startApp({ storage, daemon, connect: false });
    expect(next.registry.getSnapshot()[0]?.queryClient.getQueryState(listKey)).toMatchObject({
      status: "success",
      data: { v: "old" },
      error: null,
      fetchStatus: "idle",
    });
  });
});

describe("the live install starts from the stored data when the cached one did not (group-offline)", () => {
  const queriesOf = (registry: PluginRegistry) => registry.getSnapshot()[0]!.queryClient;
  const bundleItem = `${pluginCacheKey("host-a")}:bundle:bots`;

  /** The plugin and the device both still have what the earlier session saved. */
  async function expectKept(
    { registry, cache }: { registry: PluginRegistry; cache: ReturnType<typeof createPluginCache> },
    storage: PluginCacheStorage,
  ) {
    expect(registry.getSnapshot().map((plugin) => plugin.source)).toEqual(["live"]);
    expect(queriesOf(registry).getQueryData(threadKey)).toEqual({ v: "old" });
    await cache.flush();
    expect(await storage.getItem(queriesKey)).toContain('"v":"old"');
  }

  it("when the start-up restore was cancelled while it read the device", async () => {
    const { storage } = memoryStorage();
    const daemon = fakeDaemon({ hashes: true, bundle: bundle("one") });
    await earlierSession(storage, daemon);

    const cache = createPluginCache(storage);
    const registry = createRegistry();
    const session = { serverId: "host-a", client: daemon.client, audio, registry, cache };
    expect(await restoreCachedPlugins({ ...session, isCancelled: () => true })).toBe(false);
    await syncLiveCatalog({ ...session, isCancelled: () => false });
    await expectKept({ registry, cache }, storage);
  });

  it("when the cached bundle fails to evaluate", async () => {
    const { items, storage } = memoryStorage();
    const daemon = fakeDaemon({ hashes: true, bundle: bundle("one") });
    await earlierSession(storage, daemon);
    const { hash } = JSON.parse(items.get(bundleItem)!) as { hash: string };
    const broken = "(function() { throw 1; })";
    items.set(bundleItem, JSON.stringify({ hash, clientBundle: broken }));

    const app = await startApp({ storage, daemon });
    expect(app.beforeConnect).toEqual([]);
    await expectKept(app, storage);
  });

  it("when the app was killed between saving a new bundle and saving the index", async () => {
    const { storage } = memoryStorage();
    const daemon = fakeDaemon({ hashes: true, bundle: bundle("one") });
    await earlierSession(storage, daemon);
    // This session is killed there: the new bundle is written and the index never is.
    daemon.state.bundle = bundle("a newer one");
    const killed = gate();
    const reached = gate();
    void startApp({
      daemon,
      storage: {
        ...storage,
        setItem: async (key, value) => {
          if (key === pluginCacheKey("host-a")) {
            reached.open();
            await killed.opened;
          }
          await storage.setItem(key, value);
        },
      },
    });
    await reached.opened;

    const app = await startApp({ storage, daemon });
    expect(app.beforeConnect).toEqual([]);
    await expectKept(app, storage);
  });

  it("installs without the stored data when it cannot be read", async () => {
    const { items, storage } = memoryStorage();
    const daemon = fakeDaemon({ hashes: true, bundle: bundle("one") });
    await earlierSession(storage, daemon);
    items.set(queriesKey, JSON.stringify({ queries: [{ queryKey: ["x"] }], mutations: [] }));

    const { registry } = await startApp({ storage, daemon });
    expect(registry.getSnapshot().map((plugin) => plugin.id)).toEqual(["bots"]);
    expect(queriesOf(registry).getQueryData(threadKey)).toBeUndefined();
  });
});
