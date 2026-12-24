import appPackage from "../../package.json";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { pluginRegistry as registry } from "./registry";

const audio = { play: async () => 0 };

vi.mock("./navigation", () => ({
  createPluginNavigation: () => ({}),
}));
vi.mock("./client-runtime", () => ({
  createPluginClientRuntime: () => ({
    paseo: { dispose: async () => {} },
    rpc: async () => undefined,
    openSurface: () => undefined,
    openPanel: () => undefined,
    addComposerPill: () => ({ update() {}, remove() {} }),
    addHeaderButton: () => ({ update() {}, remove() {} }),
  }),
}));

const daemonClient = {} as DaemonClient;
const pluginRegistry = {
  getSnapshot: registry.getSnapshot,
  subscribe: registry.subscribe,
  removeHost: registry.removeHost.bind(registry),
  hasCatalog: registry.hasCatalog,
  installCatalog(
    serverId: string,
    catalog: Parameters<typeof registry.installCatalog>[1],
    options: Omit<Partial<Parameters<typeof registry.installCatalog>[2]>, "client" | "audio"> = {},
  ) {
    return registry.installCatalog(
      serverId,
      catalog.map((entry) => ({ ...entry, requirements: { paseo: `>=${appPackage.version}` } })),
      { ...options, client: daemonClient, audio },
    );
  },
};

function bundle(marker: string): string {
  return `(function() {
    const module = { exports: {} };
    module.exports.default = function(plugin) {
      function Surface() { return ${JSON.stringify(marker)}; }
      plugin.addSurface("main", Surface);
      plugin.addSidebarItem({ id: "main", title: "Example", icon: "Blocks", surface: "main" });
      plugin.addWorkspacePanel({ id: "review", title: "Review", icon: "Blocks", context: "workspace", Component: Surface });
      plugin.addCommandCenterItem({ id: "open-review", title: "Open review", icon: "Blocks", context: "workspace", onSelect() {} });
      return function() { globalThis.__pluginCleanups = (globalThis.__pluginCleanups || 0) + 1; };
    };
    return module.exports;
  })`;
}

function timelineBundle(marker: string): string {
  return `(function() {
    return { default: function(plugin) {
      plugin.addTimelineTransformer({
        id: "report",
        query: { itemType: "tool_call" },
        transform() { return ${JSON.stringify(marker)} ? { items: [] } : undefined; },
      });
      return function() {};
    } };
  })`;
}

function installedPluginIds(): string[] {
  return pluginRegistry.getSnapshot().map(({ id }) => id);
}

afterEach(() => {
  pluginRegistry.removeHost("host-a");
  pluginRegistry.removeHost("host-b");
  Reflect.deleteProperty(globalThis, "__pluginCleanups");
});

describe("PluginRegistry", () => {
  it("publishes synchronous setup once after storing the installation", () => {
    const snapshots: string[][] = [];
    const unsubscribe = pluginRegistry.subscribe(() => {
      snapshots.push(installedPluginIds());
    });

    pluginRegistry.installCatalog("host-a", [{ id: "example", clientBundle: bundle("one") }]);
    unsubscribe();

    expect(snapshots).toEqual([["example"]]);
  });

  it("reports timeline contribution changes", () => {
    const first = timelineBundle("one");
    expect(pluginRegistry.installCatalog("host-a", [{ id: "reports", clientBundle: first }])).toBe(
      true,
    );
    expect(pluginRegistry.installCatalog("host-a", [{ id: "reports", clientBundle: first }])).toBe(
      false,
    );
    expect(
      pluginRegistry.installCatalog("host-a", [
        { id: "reports", clientBundle: timelineBundle("two") },
      ]),
    ).toBe(true);
    expect(pluginRegistry.installCatalog("host-a", [])).toBe(true);
  });

  it("preserves a plugin query cache when the same bundle reconnects", () => {
    const clientBundle = bundle("one");
    pluginRegistry.installCatalog("host-a", [{ id: "example", clientBundle }]);
    const first = pluginRegistry.getSnapshot()[0];
    first?.queryClient.setQueryData(["counter"], 3);

    pluginRegistry.installCatalog("host-a", [{ id: "example", clientBundle }]);

    const second = pluginRegistry.getSnapshot()[0];
    expect(second).toBe(first);
    expect(second?.queryClient).toBe(first?.queryClient);
    expect(second?.queryClient.getQueryData(["counter"])).toBe(3);
  });

  it("replaces the query cache when the plugin bundle changes", () => {
    pluginRegistry.installCatalog("host-a", [{ id: "example", clientBundle: bundle("one") }]);
    const first = pluginRegistry.getSnapshot()[0];
    first?.queryClient.setQueryData(["counter"], 3);

    pluginRegistry.installCatalog("host-a", [{ id: "example", clientBundle: bundle("two") }]);

    const second = pluginRegistry.getSnapshot()[0];
    expect(second?.queryClient).not.toBe(first?.queryClient);
    expect(second?.queryClient.getQueryData(["counter"])).toBeUndefined();
    expect(first?.queryClient.getQueryData(["counter"])).toBeUndefined();
    expect(Reflect.get(globalThis, "__pluginCleanups")).toBe(1);
  });

  it("isolates query caches between hosts", () => {
    const clientBundle = bundle("same");
    pluginRegistry.installCatalog("host-a", [{ id: "example", clientBundle }]);
    pluginRegistry.installCatalog("host-b", [{ id: "example", clientBundle }]);
    const [hostA, hostB] = pluginRegistry.getSnapshot();
    hostA?.queryClient.setQueryData(["counter"], 3);

    expect(hostB?.queryClient.getQueryData(["counter"])).toBeUndefined();
  });

  it("cleans up the old installation before evaluating its replacement", () => {
    pluginRegistry.installCatalog("host-a", [{ id: "example", clientBundle: bundle("one") }]);
    const replacement = `(function() { return { default: function(plugin) {
      globalThis.__cleanupSeenByReplacement = globalThis.__pluginCleanups || 0;
      plugin.addSurface("main", function() { return null; });
      return function() {};
    } }; })`;

    pluginRegistry.installCatalog("host-a", [{ id: "example", clientBundle: replacement }]);

    expect(Reflect.get(globalThis, "__cleanupSeenByReplacement")).toBe(1);
    Reflect.deleteProperty(globalThis, "__cleanupSeenByReplacement");
  });

  it("keeps an unchanged bundle when explicit reload names the plugin, refreshing its data", () => {
    const clientBundle = bundle("same");
    pluginRegistry.installCatalog("host-a", [{ id: "example", clientBundle }]);
    const first = pluginRegistry.getSnapshot()[0];
    first?.queryClient.setQueryData(["attachment-search"], "cached");

    pluginRegistry.installCatalog("host-a", [{ id: "example", clientBundle }], {
      replacePluginId: "example",
    });

    const second = pluginRegistry.getSnapshot()[0];
    expect(second).toBe(first);
    expect(first?.lifetime.signal.aborted).toBe(false);
    expect(first?.queryClient.getQueryData(["attachment-search"])).toBe("cached");
    expect(first?.queryClient.getQueryState(["attachment-search"])?.isInvalidated).toBe(true);
    expect(Reflect.get(globalThis, "__pluginCleanups")).toBeUndefined();
  });

  it("replaces a changed bundle when explicit reload names the plugin", () => {
    pluginRegistry.installCatalog("host-a", [{ id: "example", clientBundle: bundle("one") }]);
    const first = pluginRegistry.getSnapshot()[0];
    first?.queryClient.setQueryData(["attachment-search"], "cached");

    pluginRegistry.installCatalog("host-a", [{ id: "example", clientBundle: bundle("two") }], {
      replacePluginId: "example",
    });

    const second = pluginRegistry.getSnapshot()[0];
    expect(second).not.toBe(first);
    expect(second?.workspacePanels.map((panel) => panel.id)).toEqual(["review"]);
    expect(second?.commandCenterItems.map((item) => item.id)).toEqual(["open-review"]);
    expect(first?.queryClient.getQueryData(["attachment-search"])).toBeUndefined();
    expect(Reflect.get(globalThis, "__pluginCleanups")).toBe(1);
  });

  it.each(["disable", "remove"])("cleans a catalog entry exactly once on %s", () => {
    pluginRegistry.installCatalog("host-a", [{ id: "example", clientBundle: bundle("one") }]);

    pluginRegistry.installCatalog("host-a", []);
    pluginRegistry.installCatalog("host-a", []);

    expect(Reflect.get(globalThis, "__pluginCleanups")).toBe(1);
    expect(pluginRegistry.getSnapshot()).toEqual([]);
  });

  it("cancels an in-flight attachment query during teardown", async () => {
    pluginRegistry.installCatalog("host-a", [{ id: "example", clientBundle: bundle("one") }]);
    const plugin = pluginRegistry.getSnapshot()[0];
    if (!plugin) throw new Error("Expected installed plugin");
    let observeAbort: () => void = () => undefined;
    const aborted = new Promise<void>((resolve) => {
      observeAbort = resolve;
    });
    void plugin.queryClient
      .fetchQuery({
        queryKey: ["plugin-attachment-search", "example"],
        queryFn: ({ signal }) =>
          new Promise<never>((_resolve, reject) => {
            signal.addEventListener("abort", () => {
              observeAbort();
              reject(new Error("aborted"));
            });
          }),
      })
      .catch(() => undefined);

    pluginRegistry.installCatalog("host-a", []);

    await aborted;
    expect(plugin.queryClient.getQueryCache().getAll()).toEqual([]);
  });

  it("continues host teardown when cleanup throws", () => {
    const throwing = `(function() { return { default: function(plugin) {
      plugin.addSurface("main", function() { return null; });
      return function() { throw new Error("cleanup exploded"); };
    } }; })`;
    pluginRegistry.installCatalog("host-a", [{ id: "example", clientBundle: throwing }]);
    pluginRegistry.getSnapshot()[0]?.queryClient.setQueryData(["counter"], 3);

    expect(() => pluginRegistry.removeHost("host-a")).not.toThrow();
    expect(pluginRegistry.getSnapshot()).toEqual([]);
  });
});

describe("PluginRegistry: phone-home device cache", () => {
  const persisted = (data: unknown) => ({
    mutations: [],
    queries: [
      {
        queryKey: ["bots", "list"],
        queryHash: JSON.stringify(["bots", "list"]),
        meta: { persist: true },
        state: {
          data,
          dataUpdateCount: 1,
          dataUpdatedAt: 1,
          error: null,
          errorUpdateCount: 0,
          errorUpdatedAt: 0,
          fetchFailureCount: 0,
          fetchFailureReason: null,
          fetchMeta: null,
          isInvalidated: false,
          status: "success" as const,
          fetchStatus: "idle" as const,
        },
      },
    ],
  });

  it("starts a cached install from the persisted queries", () => {
    pluginRegistry.installCatalog("host-a", [{ id: "bots", clientBundle: bundle("one") }], {
      source: "cache",
      queries: new Map([["bots", persisted(["flint"])]]),
    });
    const cached = pluginRegistry.getSnapshot()[0];
    expect(cached?.source).toBe("cache");
    expect(cached?.queryClient.getQueryData(["bots", "list"])).toEqual(["flint"]);
  });

  it("keeps a cached install when the live bundle is the same, and replaces a changed one without a gap", () => {
    pluginRegistry.installCatalog("host-a", [{ id: "bots", clientBundle: bundle("one") }], {
      source: "cache",
      queries: new Map([["bots", persisted(["flint"])]]),
    });
    const cached = pluginRegistry.getSnapshot()[0];
    pluginRegistry.installCatalog("host-a", [{ id: "bots", clientBundle: bundle("one") }]);
    expect(pluginRegistry.getSnapshot()[0]).toBe(cached);
    expect(cached?.source).toBe("live");

    pluginRegistry.removeHost("host-a");
    pluginRegistry.installCatalog("host-a", [{ id: "bots", clientBundle: bundle("one") }], {
      source: "cache",
      queries: new Map([["bots", persisted(["flint"])]]),
    });
    const cachedAgain = pluginRegistry.getSnapshot()[0];
    const snapshots: string[][] = [];
    const unsubscribe = pluginRegistry.subscribe(() => snapshots.push(installedPluginIds()));
    pluginRegistry.installCatalog("host-a", [{ id: "bots", clientBundle: bundle("two") }]);
    unsubscribe();
    const live = pluginRegistry.getSnapshot()[0];
    expect(live).not.toBe(cachedAgain);
    expect(live?.source).toBe("live");
    expect(live?.queryClient.getQueryData(["bots", "list"])).toEqual(["flint"]);
    expect(snapshots.every((ids) => ids.includes("bots"))).toBe(true);
    expect(cachedAgain?.lifetime.signal.aborted).toBe(true);
  });

  it("restores the cached home with a host forwarder before the host has a client", async () => {
    const { restoreCachedPlugins } = await import("./plugin-cache-runtime");
    const { createHostClientForwarder } = await import("./host-client-forwarder");
    const entry = {
      id: "bots",
      clientBundle: bundle("one"),
      requirements: { paseo: `>=${appPackage.version}` },
    } as Parameters<typeof registry.installCatalog>[1][number];
    const cache = {
      load: async () => ({
        serverId: "host-a",
        savedAt: 1,
        plugins: [{ entry, queries: persisted(["flint"]) }],
      }),
      forget: async () => {},
      track: async () => {},
    };

    let hostClient: DaemonClient | null = null;
    const listeners = new Set<() => void>();
    const restored = await restoreCachedPlugins({
      serverId: "host-a",
      client: createHostClientForwarder({
        getClient: () => hostClient,
        subscribe: (listener) => {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
      }),
      audio,
      isCancelled: () => false,
      cache,
      registry,
    });

    const cached = pluginRegistry.getSnapshot()[0];
    expect(restored).toBe(true);
    expect(cached?.source).toBe("cache");
    expect(cached?.queryClient.getQueryData(["bots", "list"])).toEqual(["flint"]);
    // A call made before the host connects waits for its client instead of failing.
    const answer = cached?.invoke("bots.list", {});
    hostClient = {
      invokePluginRpc: async (pluginId: string, method: string) => `${pluginId}.${method}`,
    } as unknown as DaemonClient;
    for (const listener of Array.from(listeners)) listener();
    await expect(answer).resolves.toBe("bots.bots.list");
    expect(pluginRegistry.hasCatalog("host-a")).toBe(true);
  });
});
