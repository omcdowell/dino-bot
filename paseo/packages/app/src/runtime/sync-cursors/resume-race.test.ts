import { afterEach, describe, expect, it } from "vitest";
import {
  AgentSnapshotPayloadSchema,
  type AgentSnapshotPayload,
  type SessionOutboundMessage,
} from "@getpaseo/protocol/messages";
import type { SyncCursor } from "@getpaseo/protocol/sync-cursor";
import { HeadsLog, HeadsSync } from "../../../../server/src/server/session/sync/heads-sync";
import { DirectorySync } from "@/runtime/directory-sync";
import { useSessionStore } from "@/stores/session-store";
import { useDraftStore } from "@/stores/draft-store";
import { buildDraftStoreKey } from "@/stores/draft-keys";
import { HostSyncCursors, type SyncCursorClient } from "./index";

/**
 * The resume race (overhaul A8): the phone's HostSyncCursors, the real DirectorySync and the
 * daemon's real HeadsSync, joined by an in-order link. Requests reach the daemon in the order the
 * phone sent them; each answer is delivered before the next request is read, as on one socket.
 *
 * With more than one snapshot page (more than 100 heads), a second heads stream that overlaps
 * the first (the attach pull racing the hello answer, a foreground pull, a delta) must not commit
 * a partial list with `replace`, and a head that leaves the list must not clear its draft.
 */

const SERVER = "race-host";
const NOW = "2026-12-01T00:00:00.000Z";

function agent(i: number): AgentSnapshotPayload {
  return AgentSnapshotPayloadSchema.parse({
    id: `agent-${String(i).padStart(4, "0")}`,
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
    title: `Task ${i}`,
    labels: {},
  });
}

type ConnectionStatus = { status: "connected" } | { status: "connecting"; attempt: number };
type Request =
  | { kind: "hello"; rs: Record<string, SyncCursor | null> | null }
  | { kind: "pull"; requestId: string; cursors: Record<string, SyncCursor | null>; after?: string };

/** One daemon (one heads log, one epoch) and its agents. */
class Daemon {
  log: HeadsLog;
  heads: AgentSnapshotPayload[];

  constructor(count: number, epoch = "epoch-1") {
    this.log = new HeadsLog(epoch);
    this.heads = Array.from({ length: count }, (_, i) => agent(i));
  }

  /** A daemon restart: same agents, new epoch. */
  restart(epoch: string): void {
    this.log = new HeadsLog(epoch);
  }

  remove(id: string): void {
    this.heads = this.heads.filter((head) => head.id !== id);
    this.log.touch(id);
  }

  add(head: AgentSnapshotPayload): void {
    this.heads = [...this.heads, head];
    this.log.touch(head.id);
  }
}

/** One socket between the phone and the daemon: a session's HeadsSync on one end. */
class Link {
  readonly requests: Request[] = [];
  readonly handled: Request[] = [];
  bytesDown = 0;
  bytesUp = 0;
  private readonly raw = new Set<(message: SessionOutboundMessage) => void>();
  private readonly statuses = new Set<(status: ConnectionStatus) => void>();
  private status: ConnectionStatus | { status: "disconnected" } = { status: "disconnected" };
  private serverInfo: { features: { syncCursors: boolean } } | null = null;
  private session: HeadsSync | null = null;

  readonly client: SyncCursorClient & {
    subscribeConnectionStatus(listener: (status: ConnectionStatus) => void): () => void;
  };

  constructor(
    private readonly daemon: Daemon,
    private readonly resumeCursors: (
      client: SyncCursorClient,
    ) => Record<string, SyncCursor | null> | null,
  ) {
    this.client = {
      subscribeRawMessages: (handler) => {
        this.raw.add(handler);
        return () => this.raw.delete(handler);
      },
      sendSyncPull: (request) => {
        this.bytesUp += JSON.stringify(request).length;
        this.requests.push({ kind: "pull", ...request });
      },
      getLastServerInfoMessage: () => this.serverInfo,
      subscribeConnectionStatus: (listener) => {
        this.statuses.add(listener);
        listener(this.status as ConnectionStatus);
        return () => this.statuses.delete(listener);
      },
    };
  }

  /** DaemonClient.connect: "connecting", the hello (with rs), then server_info and "connected". */
  connect(): void {
    this.session?.dispose();
    this.serverInfo = null;
    this.setStatus({ status: "connecting", attempt: 0 });
    const rs = this.resumeCursors(this.client);
    this.bytesUp += JSON.stringify({ rs }).length;
    this.requests.push({ kind: "hello", rs });
    this.session = new HeadsSync({
      heads: this.daemon.log,
      listHeads: async () => this.daemon.heads,
      emit: (message) => this.deliver(message),
      fetchChat: async () => {},
      onError: (error) => {
        throw error;
      },
      coalesceMs: 0,
    });
    this.serverInfo = { features: { syncCursors: true } };
    this.setStatus({ status: "connected" });
  }

  /** The daemon reads one request and sends its answer. */
  async step(): Promise<boolean> {
    const request = this.requests.shift();
    if (!request || !this.session) return false;
    this.handled.push(request);
    if (request.kind === "hello") {
      if (request.rs) await this.session.resume(request.rs, null);
    } else {
      await this.session.resume(request.cursors, request.requestId, request.after);
    }
    return true;
  }

  /** Answers every request, including the ones the answers cause, then the watch flush. */
  async drain(): Promise<void> {
    let guard = 0;
    while (await this.step()) {
      if (++guard > 50) throw new Error("pagination loop");
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
    while (await this.step()) {
      if (++guard > 50) throw new Error("pagination loop");
    }
  }

  /** A message from the daemon on this socket, outside a request (another session's delta). */
  deliver(message: SessionOutboundMessage): void {
    this.bytesDown += JSON.stringify(message).length;
    for (const handler of this.raw) handler(message);
  }

  close(): void {
    this.session?.dispose();
    this.session = null;
  }

  private setStatus(status: ConnectionStatus): void {
    this.status = status;
    for (const listener of this.statuses) listener(status);
  }
}

interface Phone {
  sync: HostSyncCursors;
  directory: DirectorySync;
  commits: Array<{ count: number; replace: boolean }>;
  stored: { cursor: SyncCursor | null };
  dispose(): void;
}

async function phone(daemon: Daemon, options: { storedCursor?: SyncCursor } = {}): Promise<Phone> {
  useSessionStore.getState().initializeSession(SERVER, null);
  const noop = () => {};
  const directory = new DirectorySync(SERVER, {
    onAgentStoppedRunning: noop,
    markAgentLoading: noop,
    markAgentReady: noop,
    markAgentError: noop,
  });
  // The phone already lists every agent (an earlier session) and has a draft in each.
  directory.applyHeads({ heads: daemon.heads, removed: [], replace: true });
  useDraftStore.setState({ drafts: {} });
  for (const head of daemon.heads) {
    useDraftStore.getState().saveDraftInput({
      draftKey: buildDraftStoreKey({ serverId: SERVER, agentId: head.id }),
      draft: { text: `draft for ${head.id}`, attachments: [] },
    });
  }
  const commits: Phone["commits"] = [];
  const stored: Phone["stored"] = { cursor: options.storedCursor ?? null };
  let serial = 0;
  const sync = new HostSyncCursors({
    readStoredCursors: async () =>
      new Map(options.storedCursor ? [["heads", options.storedCursor]] : []),
    commitHeadsCursor: (cursor) => {
      stored.cursor = cursor;
    },
    applyHeads: (input) => {
      directory.applyHeads(input);
      commits.push({ count: input.heads.length, replace: input.replace });
    },
    applyChat: () => {},
    loadedChats: () => [],
    createRequestId: () => `request-${++serial}`,
  });
  await sync.load();
  return {
    sync,
    directory,
    commits,
    stored,
    dispose: () => {
      directory.dispose();
      useSessionStore.getState().clearSession(SERVER);
      useDraftStore.setState({ drafts: {} });
    },
  };
}

function visible(): string[] {
  return [...(useSessionStore.getState().sessions[SERVER]?.agents.keys() ?? [])].sort();
}

function drafts(): number {
  const store = useDraftStore.getState();
  return Object.keys(store.drafts).filter((key) => (store.getDraftInput(key)?.text ?? "") !== "")
    .length;
}

function ids(heads: readonly AgentSnapshotPayload[]): string[] {
  return heads.map((head) => head.id).sort();
}

const opened: Phone[] = [];
afterEach(() => {
  for (const open of opened.splice(0)) open.dispose();
});

async function openPhone(daemon: Daemon, options: { storedCursor?: SyncCursor } = {}) {
  const p = await phone(daemon, options);
  opened.push(p);
  return p;
}

/** The hello's resume cursors, as host-runtime gives them to every client of the host. */
function helloOf(sync: HostSyncCursors) {
  return () => sync.resumeCursors();
}

describe("resume race: one snapshot stream per socket", () => {
  it("the attach pull racing the hello answer commits one complete list (Codex overlap replay)", async () => {
    const daemon = new Daemon(250);
    const p = await openPhone(daemon, { storedCursor: { e: "old-epoch", s: 3 } });
    const link = new Link(daemon, helloOf(p.sync));
    // The order host-runtime used on origin/next: connect (the hello asks for a snapshot), then
    // mount, whose attach pulls again before the hello's answer is in.
    link.connect();
    const detach = p.sync.attach(link.client);
    await link.drain();
    detach();

    expect(p.commits.filter((commit) => commit.replace)).not.toHaveLength(0);
    for (const commit of p.commits.filter((c) => c.replace)) expect(commit.count).toBe(250);
    expect(visible()).toEqual(ids(daemon.heads));
    expect(drafts()).toBe(250);
    expect(p.stored.cursor).toEqual(daemon.log.log.cursor);
  });

  it("receiver mounted before connect: one stream, no second snapshot request", async () => {
    const daemon = new Daemon(250);
    const p = await openPhone(daemon, { storedCursor: { e: "old-epoch", s: 3 } });
    const link = new Link(daemon, helloOf(p.sync));
    const detach = p.sync.attach(link.client);
    link.connect();
    await link.drain();
    detach();

    // hello + two continuations (pages of 100): 3 requests, one commit.
    expect(link.handled.map((r) => r.kind)).toEqual(["hello", "pull", "pull"]);
    expect(p.commits).toEqual([{ count: 250, replace: true }]);
    expect(visible()).toEqual(ids(daemon.heads));
    expect(drafts()).toBe(250);
  });

  it("answer before mount (a reused probe, Codex 'late'): attach still asks, nothing is lost", async () => {
    const daemon = new Daemon(250);
    const p = await openPhone(daemon, { storedCursor: { e: "old-epoch", s: 3 } });
    // A probe client: its hello carried rs, but nothing on the phone listened yet.
    const link = new Link(daemon, () => p.sync.resumeCursors());
    link.connect();
    await link.step(); // the hello's first page arrives and is dropped: no listener
    const detach = p.sync.attach(link.client);
    await link.drain();
    detach();

    expect(p.commits.at(-1)).toEqual({ count: 250, replace: true });
    for (const commit of p.commits.filter((c) => c.replace)) expect(commit.count).toBe(250);
    expect(visible()).toEqual(ids(daemon.heads));
    expect(p.stored.cursor).toEqual(daemon.log.log.cursor);
  });

  it("a reused probe pulls once at attach, and not again on its later reconnects", async () => {
    const daemon = new Daemon(250);
    const p = await openPhone(daemon, { storedCursor: { e: "old-epoch", s: 3 } });
    const link = new Link(daemon, () => p.sync.resumeCursors());
    link.connect();
    const detach = p.sync.attach(link.client);
    await link.drain();
    const pullsAtAttach = link.handled.filter((r) => r.kind === "pull" && !r.after).length;
    daemon.restart("epoch-2");
    link.handled.length = 0;
    link.connect();
    await link.drain();
    detach();

    expect(pullsAtAttach).toBe(1);
    // The reconnect: the hello and two continuations, no extra first pull.
    expect(link.handled.map((r) => r.kind)).toEqual(["hello", "pull", "pull"]);
    expect(p.commits.at(-1)).toEqual({ count: 250, replace: true });
    for (const commit of p.commits.filter((c) => c.replace)) expect(commit.count).toBe(250);
    expect(p.stored.cursor?.e).toBe("epoch-2");
  });

  it("a foreground pull during paging does not cut the stream", async () => {
    const daemon = new Daemon(250);
    const p = await openPhone(daemon, { storedCursor: { e: "old-epoch", s: 3 } });
    const link = new Link(daemon, helloOf(p.sync));
    const detach = p.sync.attach(link.client);
    link.connect();
    await link.step(); // first page in, the phone asks for page 2
    p.sync.pull(); // the app comes back to the foreground
    await link.step(); // page 2 in
    p.sync.pull();
    await link.drain();
    detach();

    for (const commit of p.commits.filter((c) => c.replace)) expect(commit.count).toBe(250);
    expect(p.commits.some((c) => c.replace)).toBe(true);
    expect(visible()).toEqual(ids(daemon.heads));
    expect(drafts()).toBe(250);
  });

  it("a delta during paging does not cut the stream; its removal still lands", async () => {
    const daemon = new Daemon(250);
    const p = await openPhone(daemon, { storedCursor: { e: "old-epoch", s: 3 } });
    const link = new Link(daemon, helloOf(p.sync));
    const detach = p.sync.attach(link.client);
    link.connect();
    await link.step(); // page 1 in
    // Another session on the same daemon holds a current cursor; another device deletes an agent,
    // and the delta that answers it reaches this phone between two pages.
    const from = daemon.log.log.cursor;
    const gone = daemon.heads[42]!.id;
    daemon.remove(gone);
    const other = new HeadsSync({
      heads: daemon.log,
      listHeads: async () => daemon.heads,
      emit: (message) => link.deliver(message),
      fetchChat: async () => {},
      onError: (error) => {
        throw error;
      },
    });
    await other.resume({ heads: from }, "other-device");
    other.dispose();
    await link.drain();
    detach();

    // A page listed before the delete still has it; the watch delta after the last page removes it.
    for (const commit of p.commits.filter((c) => c.replace)) {
      expect(commit.count).toBeGreaterThanOrEqual(249);
    }
    expect(visible()).toEqual(ids(daemon.heads));
    expect(visible()).not.toContain(gone);
    expect(drafts()).toBe(250);
  });

  it("a reconnect during paging drops the old stream; the new hello's stream completes", async () => {
    const daemon = new Daemon(250);
    const p = await openPhone(daemon, { storedCursor: { e: "old-epoch", s: 3 } });
    const link = new Link(daemon, helloOf(p.sync));
    const detach = p.sync.attach(link.client);
    link.connect();
    await link.step(); // page 1 in, page 2 asked
    daemon.restart("epoch-2");
    link.requests.length = 0; // the socket died with the request on it
    link.connect();
    await link.drain();
    detach();

    for (const commit of p.commits.filter((c) => c.replace)) expect(commit.count).toBe(250);
    expect(p.commits.filter((c) => c.replace)).toHaveLength(1);
    expect(p.stored.cursor?.e).toBe("epoch-2");
    expect(visible()).toEqual(ids(daemon.heads));
  });

  it("agents created or deleted on the daemon during paging are all right after the watch delta", async () => {
    const daemon = new Daemon(250);
    const p = await openPhone(daemon, { storedCursor: { e: "old-epoch", s: 3 } });
    const link = new Link(daemon, helloOf(p.sync));
    const detach = p.sync.attach(link.client);
    link.connect();
    await link.step(); // page 1 (agent-0000..0099)
    daemon.add({ ...agent(9000), id: "agent-0000a" }); // sorts into page 1, already sent
    daemon.add({ ...agent(9001), id: "agent-9001" }); // sorts after every page
    daemon.remove(daemon.heads[150]!.id); // on page 2, not sent yet
    daemon.remove(daemon.heads[10]!.id); // on page 1, already sent
    await link.drain();
    detach();

    expect(visible()).toEqual(ids(daemon.heads));
    expect(p.stored.cursor).toEqual(daemon.log.log.cursor);
  });
});

describe("drafts", () => {
  it("a head that leaves the list keeps its draft", async () => {
    const daemon = new Daemon(3);
    const p = await openPhone(daemon);
    const gone = daemon.heads[1]!.id;
    p.directory.applyHeads({ heads: [], removed: [gone], replace: false });
    expect(visible()).not.toContain(gone);
    expect(
      useDraftStore
        .getState()
        .getDraftInput(buildDraftStoreKey({ serverId: SERVER, agentId: gone }))?.text,
    ).toBe(`draft for ${gone}`);
  });

  it("archiving an agent on this device clears its draft", async () => {
    const daemon = new Daemon(3);
    const p = await openPhone(daemon);
    const archived = daemon.heads[0]!.id;
    p.directory.archiveAgent(archived, NOW);
    expect(
      useDraftStore
        .getState()
        .getDraftInput(buildDraftStoreKey({ serverId: SERVER, agentId: archived }))?.text ?? "",
    ).toBe("");
  });
});
