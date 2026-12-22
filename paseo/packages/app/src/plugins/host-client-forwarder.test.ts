import type { OwnedSubscription, SubscriptionObserver } from "@getpaseo/client";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { describe, expect, it } from "vitest";
import { createHostClientForwarder, type HostClientSource } from "./host-client-forwarder";

/** The host runtime store for one host, reduced to what the forwarder reads. */
function hostSource() {
  let client: DaemonClient | null = null;
  const listeners = new Set<() => void>();
  const source: HostClientSource = {
    getClient: () => client,
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
  return {
    source,
    listeners,
    setClient(next: DaemonClient | null) {
      client = next;
      for (const listener of Array.from(listeners)) listener();
    },
  };
}

interface Snapshot {
  subscriptionId: string;
  entries: string[];
}

/**
 * An owned subscription as the client's: a late observer gets the last snapshot, and the
 * subscription can deliver again (a reconnect of the same client).
 */
function fakeObservation(id: string) {
  const observers = new Set<SubscriptionObserver<Snapshot>>();
  let last: Snapshot | null = null;
  let resolveReady!: (snapshot: Snapshot) => void;
  const ready = new Promise<Snapshot>((resolve) => {
    resolveReady = resolve;
  });
  const state = { released: false };
  const handle = {
    get subscriptionId() {
      return last?.subscriptionId ?? null;
    },
    ready,
    subscribe(observer: SubscriptionObserver<Snapshot>) {
      observers.add(observer);
      if (last) observer.snapshot(last);
      return () => {
        observers.delete(observer);
      };
    },
    async release() {
      state.released = true;
      observers.clear();
    },
  } as unknown as OwnedSubscription<{ entries: string[] }>;
  return {
    handle,
    state,
    deliver(entries: string[]) {
      last = { subscriptionId: id, entries };
      resolveReady(last);
      for (const observer of Array.from(observers)) observer.snapshot(last);
    },
    update(message: unknown) {
      for (const observer of Array.from(observers)) observer.update(message as never);
    },
  };
}

function fakeClient(name: string) {
  const observations: Array<ReturnType<typeof fakeObservation>> = [];
  const timelines: Array<{
    agentId: string;
    handler: (message: unknown) => void;
    released: boolean;
    resolve: () => void;
  }> = [];
  const client = {
    name,
    async invokePluginRpc(pluginId: string, method: string) {
      return `${name}:${pluginId}.${method}`;
    },
    getLastServerInfoMessage: () => ({ serverId: name }),
    supportsBackgroundWorkspaces: () => true,
    observeAgents(_input: unknown) {
      const observation = fakeObservation(`${name}-agents-${observations.length + 1}`);
      observations.push(observation);
      return observation.handle;
    },
    subscribeAgentTimeline(agentId: string, handler: (message: unknown) => void) {
      let resolve!: () => void;
      const ready = new Promise<void>((done) => {
        resolve = done;
      });
      const entry = { agentId, handler, released: false, resolve };
      timelines.push(entry);
      const subscription = Object.assign(() => undefined, {
        ready,
        subscriptionId: `${name}-timeline-${timelines.length}`,
        async release() {
          entry.released = true;
        },
      });
      return subscription;
    },
  };
  return { client: client as unknown as DaemonClient, observations, timelines };
}

const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

describe("host client forwarder", () => {
  it("holds requests made before the host has a client and sends them to the first one", async () => {
    const host = hostSource();
    const forwarder = createHostClientForwarder(host.source);
    let answer: unknown = "pending";
    let failure: unknown = null;
    void forwarder.invokePluginRpc("bots", "bots.list", {}).then(
      (value) => {
        answer = value;
        return undefined;
      },
      (error: unknown) => {
        failure = error;
      },
    );
    await settle();
    expect(answer).toBe("pending");
    expect(failure).toBeNull();

    host.setClient(fakeClient("first").client);
    await settle();
    expect(answer).toBe("first:bots.bots.list");
    // The waiters are answered and the store subscription is dropped.
    expect(host.listeners.size).toBe(0);
  });

  it("sends requests to whatever client the host has now", async () => {
    const host = hostSource();
    const forwarder = createHostClientForwarder(host.source);
    host.setClient(fakeClient("first").client);
    await expect(forwarder.invokePluginRpc("bots", "a", {})).resolves.toBe("first:bots.a");
    host.setClient(fakeClient("second").client);
    await expect(forwarder.invokePluginRpc("bots", "a", {})).resolves.toBe("second:bots.a");
  });

  it("answers synchronous getters as a client before its handshake, then forwards them", () => {
    const host = hostSource();
    const forwarder = createHostClientForwarder(host.source);
    expect(forwarder.getLastServerInfoMessage()).toBeNull();
    expect(forwarder.supportsBackgroundWorkspaces()).toBe(false);
    expect(forwarder.getConnectionState()).toEqual({ status: "disconnected" });
    expect(() => forwarder.ensureConnected()).not.toThrow();
    // Awaiting the forwarder itself does not hang (it is not a thenable).
    expect((forwarder as unknown as { then?: unknown }).then).toBeUndefined();

    host.setClient(fakeClient("first").client);
    expect(forwarder.getLastServerInfoMessage()).toEqual({ serverId: "first" });
    expect(forwarder.supportsBackgroundWorkspaces()).toBe(true);
  });

  it("opens an observation made before the host has a client when it gets one", async () => {
    const host = hostSource();
    const forwarder = createHostClientForwarder(host.source);
    const subscription = forwarder.observeAgents({ filter: {} } as never);
    const seen: string[][] = [];
    subscription.subscribe({
      snapshot: (snapshot) => seen.push((snapshot as unknown as Snapshot).entries),
      update: () => undefined,
    });
    expect(subscription.subscriptionId).toBeNull();

    const first = fakeClient("first");
    host.setClient(first.client);
    expect(first.observations).toHaveLength(1);
    first.observations[0]!.deliver(["alpha"]);
    await expect(subscription.ready).resolves.toMatchObject({ entries: ["alpha"] });
    expect(seen).toEqual([["alpha"]]);
    expect(subscription.subscriptionId).toBe("first-agents-1");
  });

  it("gives a late observer the last snapshot, as the client's own subscription does", () => {
    const host = hostSource();
    const first = fakeClient("first");
    host.setClient(first.client);
    const forwarder = createHostClientForwarder(host.source);
    const subscription = forwarder.observeAgents({ filter: {} } as never);
    first.observations[0]!.deliver(["alpha"]);
    const seen: string[][] = [];
    subscription.subscribe({
      snapshot: (snapshot) => seen.push((snapshot as unknown as Snapshot).entries),
      update: () => undefined,
    });
    expect(seen).toEqual([["alpha"]]);
  });

  it("moves an observation to the host's next client and releases the old one", async () => {
    const host = hostSource();
    const forwarder = createHostClientForwarder(host.source);
    const first = fakeClient("first");
    host.setClient(first.client);
    const subscription = forwarder.observeAgents({ filter: {} } as never);
    const seen: string[][] = [];
    const updates: unknown[] = [];
    subscription.subscribe({
      snapshot: (snapshot) => seen.push((snapshot as unknown as Snapshot).entries),
      update: (message) => updates.push(message),
    });
    first.observations[0]!.deliver(["alpha"]);

    // The connection drops: the host has no client; the observation keeps what it had.
    host.setClient(null);
    expect(first.observations[0]!.state.released).toBe(false);

    const second = fakeClient("second");
    host.setClient(second.client);
    expect(first.observations[0]!.state.released).toBe(true);
    second.observations[0]!.deliver(["alpha", "bravo"]);
    second.observations[0]!.update({ type: "agent_update" });
    // The released subscription's late messages do not reach the observer.
    first.observations[0]!.deliver(["stale"]);
    expect(seen).toEqual([["alpha"], ["alpha", "bravo"]]);
    expect(updates).toEqual([{ type: "agent_update" }]);
    expect(subscription.subscriptionId).toBe("second-agents-1");

    await subscription.release();
    expect(second.observations[0]!.state.released).toBe(true);
    host.setClient(fakeClient("third").client);
    expect(host.listeners.size).toBe(0);
  });

  it("rejects ready when released before any client answered", async () => {
    const host = hostSource();
    const forwarder = createHostClientForwarder(host.source);
    const subscription = forwarder.observeAgents({ filter: {} } as never);
    await subscription.release();
    await expect(subscription.ready).rejects.toThrow("Subscription released");
    expect(() =>
      subscription.subscribe({ snapshot: () => undefined, update: () => undefined }),
    ).toThrow("Subscription released");
  });

  it("follows the host's client for a timeline and reports the move as a restore", async () => {
    const host = hostSource();
    const forwarder = createHostClientForwarder(host.source);
    const messages: unknown[] = [];
    const timeline = forwarder.subscribeAgentTimeline("agent-1", (message) =>
      messages.push(message),
    );
    expect(timeline.subscriptionId).toBeNull();

    const first = fakeClient("first");
    host.setClient(first.client);
    first.timelines[0]!.resolve();
    await timeline.ready;
    expect(timeline.subscriptionId).toBe("first-timeline-1");
    expect(messages).toEqual([]);

    const second = fakeClient("second");
    host.setClient(second.client);
    expect(first.timelines[0]!.released).toBe(true);
    second.timelines[0]!.resolve();
    await settle();
    expect(messages).toEqual([
      {
        type: "agent.timeline.subscription_restored",
        payload: { agentId: "agent-1", subscriptionId: "second-timeline-1" },
      },
    ]);

    await timeline.release();
    expect(second.timelines[0]!.released).toBe(true);
    expect(host.listeners.size).toBe(0);
  });
});
