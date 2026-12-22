import type { OwnedSubscription, SubscriptionObserver } from "@getpaseo/client";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";

/** Where the forwarder finds the host's client: the host runtime store, for one host. */
export interface HostClientSource {
  getClient(): DaemonClient | null;
  /** Called on every change of the host's runtime snapshot (a client appears, changes or goes). */
  subscribe(listener: () => void): () => void;
}

type ClientMethod = (...args: unknown[]) => unknown;
type TimelineHandler = Parameters<DaemonClient["subscribeAgentTimeline"]>[1];
type TimelineSubscription = ReturnType<DaemonClient["subscribeAgentTimeline"]>;

/**
 * What a client that has not connected yet answers synchronously (no handshake, no server info).
 * Everything else a cached plugin calls is a request, which waits for the host.
 */
const BEFORE_HANDSHAKE: Partial<Record<keyof DaemonClient, ClientMethod>> = {
  getLastServerInfoMessage: () => null,
  supportsBackgroundWorkspaces: () => false,
  getConnectionState: () => ({ status: "disconnected" }),
  ensureConnected: () => undefined,
};

/**
 * A daemon client for plugins installed from the device cache (plugin cache), which start before
 * the host has a client (at start-up, or with no connection at all). It behaves as a client that
 * has not connected yet, and follows whatever client the host has from then on:
 * - requests made before the host has a client wait for one, then go to it (they do not fail);
 * - observations (`observe*`, `subscribeAgentTimeline`) open when the host gets a client and open
 *   again on every new client; a client's own reconnects reopen them as for any caller;
 * - synchronous getters answer as before a handshake (`BEFORE_HANDSHAKE`).
 * So a plugin's start-up code (`client.paseo.agents.list({ subscribe })`) works the same from the
 * cache as from the live catalog, and its screens keep their cached data while the host is away.
 */
export function createHostClientForwarder(source: HostClientSource): DaemonClient {
  const waiters = new Set<(client: DaemonClient) => void>();
  let unsubscribeWaiters: (() => void) | null = null;

  const whenClient = (): Promise<DaemonClient> => {
    const current = source.getClient();
    if (current) return Promise.resolve(current);
    return new Promise((resolve) => {
      waiters.add(resolve);
      unsubscribeWaiters ??= source.subscribe(() => {
        const client = source.getClient();
        if (!client) return;
        const pending = [...waiters];
        waiters.clear();
        unsubscribeWaiters?.();
        unsubscribeWaiters = null;
        for (const resolveWaiter of pending) resolveWaiter(client);
      });
    });
  };

  const forwarder = new Proxy(
    {},
    {
      get(_target, property) {
        if (property === "then") return undefined;
        if (property === "subscribeAgentTimeline") {
          return (agentId: string, handler: TimelineHandler) =>
            followTimeline(source, agentId, handler);
        }
        if (typeof property === "string" && property.startsWith("observe")) {
          return (...args: unknown[]) =>
            followObservation(
              source,
              (client) =>
                (Reflect.get(client, property, client) as ClientMethod).apply(
                  client,
                  args,
                ) as OwnedSubscription<unknown>,
            );
        }
        const client = source.getClient();
        if (client) {
          const value: unknown = Reflect.get(client, property, client);
          return typeof value === "function" ? value.bind(client) : value;
        }
        const beforeHandshake = BEFORE_HANDSHAKE[property as keyof DaemonClient];
        if (beforeHandshake) return beforeHandshake;
        return async (...args: unknown[]) => {
          const ready = await whenClient();
          const method = Reflect.get(ready, property, ready);
          if (typeof method !== "function") {
            throw new TypeError(`The host client has no method ${String(property)}`);
          }
          return (method as ClientMethod).apply(ready, args);
        };
      },
    },
  );
  return forwarder as DaemonClient;
}

/**
 * One observation that lives on whatever client the host has: opened on the current client (or
 * when the host gets one), released and opened again on the next client. The handle is stable, so
 * the plugin (and `createPaseoApi`, which owns it) keeps one subscription for its whole life. Each
 * observer subscribes to the current inner subscription, so it gets the inner one's replay (last
 * snapshot and buffered updates) like a direct caller.
 */
function followObservation<T>(
  source: HostClientSource,
  open: (client: DaemonClient) => OwnedSubscription<T>,
): OwnedSubscription<T> {
  type Snapshot = T & { subscriptionId: string };
  const observers = new Map<SubscriptionObserver<Snapshot>, () => void>();
  let boundClient: DaemonClient | null = null;
  let inner: OwnedSubscription<T> | null = null;
  let released = false;
  let settled = false;
  let resolveReady!: (snapshot: Snapshot) => void;
  let rejectReady!: (error: unknown) => void;
  const ready = new Promise<Snapshot>((resolve, reject) => {
    resolveReady = resolve;
    rejectReady = reject;
  });
  void ready.catch(() => {});
  const settle = (outcome: () => void) => {
    if (settled) return;
    settled = true;
    outcome();
  };

  const bind = () => {
    if (released) return;
    const client = source.getClient();
    if (!client || client === boundClient) return;
    const previous = inner;
    boundClient = client;
    const current = open(client);
    inner = current;
    void current.ready.then(
      (snapshot) => settle(() => resolveReady(snapshot)),
      (error: unknown) => {
        if (inner === current) settle(() => rejectReady(error));
      },
    );
    for (const observer of observers.keys()) observers.set(observer, current.subscribe(observer));
    void previous?.release().catch(() => undefined);
  };
  const unsubscribe = source.subscribe(bind);
  bind();

  return {
    get subscriptionId() {
      return inner?.subscriptionId ?? null;
    },
    ready,
    subscribe(observer) {
      if (released) throw new Error("Subscription released");
      observers.set(observer, inner ? inner.subscribe(observer) : () => {});
      return () => {
        observers.get(observer)?.();
        observers.delete(observer);
      };
    },
    async release() {
      if (released) return;
      released = true;
      unsubscribe();
      observers.clear();
      settle(() => rejectReady(new Error("Subscription released")));
      const current = inner;
      inner = null;
      await current?.release();
    },
  };
}

/**
 * `subscribeAgentTimeline` on whatever client the host has, with the same handle shape. Moving to a
 * new client reports `agent.timeline.subscription_restored`, as a reconnect of one client does.
 */
function followTimeline(
  source: HostClientSource,
  agentId: string,
  handler: TimelineHandler,
): TimelineSubscription {
  let current: TimelineSubscription | null = null;
  let boundClient: DaemonClient | null = null;
  let released = false;
  let resolveReady!: () => void;
  const ready = new Promise<void>((resolve) => {
    resolveReady = resolve;
  });
  const bind = () => {
    if (released) return;
    const client = source.getClient();
    if (!client || client === boundClient) return;
    const previous = current;
    boundClient = client;
    const next = client.subscribeAgentTimeline(agentId, handler);
    current = next;
    void next.ready.then(
      () => {
        resolveReady();
        // A new client is a reconnect to the consumer: live delivery resumed, history may have gaps.
        if (previous && current === next && !released && next.subscriptionId) {
          handler({
            type: "agent.timeline.subscription_restored",
            payload: { agentId, subscriptionId: next.subscriptionId },
          });
        }
        return undefined;
      },
      () => undefined,
    );
    void previous?.release().catch(() => undefined);
  };
  const unsubscribe = source.subscribe(bind);
  bind();
  const release = async () => {
    if (released) return;
    released = true;
    unsubscribe();
    const last = current;
    current = null;
    await last?.release();
  };
  const subscription = Object.assign(
    () => {
      void release().catch(() => undefined);
    },
    {
      ready,
      release,
    },
  );
  Object.defineProperty(subscription, "subscriptionId", {
    get: () => current?.subscriptionId ?? null,
  });
  return subscription as TimelineSubscription;
}
