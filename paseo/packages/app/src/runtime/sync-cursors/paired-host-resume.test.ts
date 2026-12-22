import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, expect, it } from "vitest";
import { WebSocketServer, type WebSocket } from "ws";
import { AgentSnapshotPayloadSchema } from "@getpaseo/protocol/messages";
import { defaultHostAppearance } from "@/hosts/appearance";
import { getFeatureCacheRegistry } from "@/runtime/feature-cache-store";
import { HostRuntimeStore } from "@/runtime/host-runtime";
import { resetPhoneStoreForTests } from "@/runtime/phone-store";
import { createNodeSqliteDriver } from "@/runtime/replica-cache/node-sqlite-driver";
import { createSqliteReplicaRowStore } from "@/runtime/replica-cache/row-store-sqlite";
import { useSessionStore } from "@/stores/session-store";

/**
 * A host paired by its address: the probe that pairs it does not know the server id until the
 * daemon answers, and it stays the host's client. Its later hellos (the daemon restarted, the
 * link dropped) must carry that host's cursors, or no heads arrive for the rest of the run: a
 * phone showing no list asks for nothing else, so a new chat opened by link never loaded.
 * The real HostRuntimeStore, DaemonClient and HostSyncCursors against a scripted daemon.
 */

const SERVER_ID = "srv_paired";
const CURSOR = { e: "epoch-1", s: 7 };
const NOW = "2026-12-01T00:00:00.000Z";

const FEATURES = { syncCursors: true };

const agent = (id: string) =>
  AgentSnapshotPayloadSchema.parse({
    id,
    provider: "codex",
    cwd: "/work/repo",
    model: null,
    createdAt: NOW,
    updatedAt: NOW,
    lastUserMessageAt: null,
    status: "idle",
    currentModeId: null,
    availableModes: [],
    pendingPermissions: [],
    title: id,
    labels: {},
  });
const olderChat = agent("agent-older");
const newChat = agent("agent-new");

type Resume = Record<string, unknown> | undefined;

/** Has `chats` on its first socket and one new chat after; it tells heads only when asked. */
class ScriptedDaemon {
  readonly hellos: Resume[] = [];
  /** The chats it has before the restart. */
  chats: ReturnType<typeof agent>[] = [];
  private socket: WebSocket | null = null;
  private waiting: Array<{ count: number; resolve: () => void }> = [];

  private constructor(private readonly server: WebSocketServer) {
    server.on("connection", (socket) => {
      this.socket = socket;
      socket.on("message", (data) => this.receive(socket, JSON.parse(String(data))));
    });
  }

  static async start(): Promise<ScriptedDaemon> {
    const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    await new Promise<void>((resolve) => server.once("listening", resolve));
    return new ScriptedDaemon(server);
  }

  get endpoint(): string {
    return `127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }

  dropConnection(): void {
    this.socket?.terminate();
  }

  async helloCount(count: number): Promise<void> {
    if (this.hellos.length >= count) return;
    await new Promise<void>((resolve) => this.waiting.push({ count, resolve }));
  }

  async stop(): Promise<void> {
    for (const socket of this.server.clients) socket.terminate();
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }

  private receive(
    socket: WebSocket,
    frame: { type: string; rs?: Resume; message?: { type: string; requestId?: string } },
  ): void {
    if (frame.type === "hello") {
      this.hellos.push(frame.rs);
      this.send(socket, {
        type: "status",
        payload: {
          status: "server_info",
          serverId: SERVER_ID,
          hostname: "box",
          version: null,
          cv2: 1,
          fh: "features-hash",
          features: FEATURES,
        },
      });
      if (frame.rs) this.sendHeads(socket, null);
      this.waiting = this.waiting.filter((waiter) => {
        if (this.hellos.length < waiter.count) return true;
        waiter.resolve();
        return false;
      });
      return;
    }
    if (frame.message?.type === "sync.pull.request") {
      this.sendHeads(socket, frame.message.requestId ?? null);
    }
  }

  private sendHeads(socket: WebSocket, requestId: string | null): void {
    this.send(socket, {
      type: "sync.heads",
      payload: {
        requestId,
        kind: "snapshot",
        cursor: CURSOR,
        heads: this.hellos.length > 1 ? [...this.chats, newChat] : this.chats,
        removed: [],
        next: null,
      },
    });
  }

  private send(socket: WebSocket, message: unknown): void {
    socket.send(JSON.stringify({ type: "session", message }));
  }
}

let daemon: ScriptedDaemon;
let store: HostRuntimeStore;

/** Resolves when the session store satisfies `check` (the test's own timeout bounds it). */
function sessionState(check: () => boolean): Promise<void> {
  return new Promise((resolve) => {
    if (check()) return resolve();
    const unsubscribe = useSessionStore.subscribe(() => {
      if (!check()) return;
      unsubscribe();
      resolve();
    });
  });
}

beforeEach(async () => {
  const rowStore = createSqliteReplicaRowStore(createNodeSqliteDriver(), 2);
  resetPhoneStoreForTests({ rowStore, buildEnabled: true });
  daemon = await ScriptedDaemon.start();
  store = new HostRuntimeStore({
    storage: { getItem: async () => null, setItem: async () => {}, removeItem: async () => {} },
    replicaRowStore: rowStore,
    unloadJournal: null,
  });
});

afterEach(async () => {
  store.syncHosts([]);
  await daemon.stop();
  resetPhoneStoreForTests({});
});

async function expectResumeAfterDrop(): Promise<void> {
  daemon.dropConnection();
  await daemon.helloCount(2);
  // The cursor it had, or null (everything) when the link dropped before the first answer.
  expect(daemon.hellos[1]).toHaveProperty("heads");
  await sessionState(
    () => useSessionStore.getState().sessions[SERVER_ID]?.agents.has(newChat.id) === true,
  );
}

it.each([
  { name: "an empty server", chats: [] },
  { name: "a server with a chat", chats: [olderChat] },
])("a host paired by its address resumes its heads on the next hello: $name", async ({ chats }) => {
  daemon.chats = chats;
  await store.probeAndUpsertDirectConnection({ endpoint: daemon.endpoint });
  await expectResumeAfterDrop();
});

it("a placeholder host resumes its heads once the daemon told its server id", async () => {
  store.syncHosts([
    {
      serverId: `local:${daemon.endpoint}`,
      label: "local",
      appearance: defaultHostAppearance(),
      lifecycle: {},
      connections: [
        { id: `direct:${daemon.endpoint}`, type: "directTcp", endpoint: daemon.endpoint },
      ],
      preferredConnectionId: `direct:${daemon.endpoint}`,
      createdAt: NOW,
      updatedAt: NOW,
    },
  ]);
  await sessionState(() => useSessionStore.getState().sessions[SERVER_ID]?.client != null);
  await expectResumeAfterDrop();
});

it("the feature map of a host paired by its address is stored under that host only", async () => {
  await store.probeAndUpsertDirectConnection({ endpoint: daemon.endpoint });
  const registry = getFeatureCacheRegistry();
  expect(registry.cacheFor("").get()).toBeNull();
  expect(registry.cacheFor(SERVER_ID).get()).toEqual({ hash: "features-hash", features: FEATURES });
});
