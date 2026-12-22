import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import path from "node:path";
import { afterAll, afterEach, beforeAll, expect, test } from "vitest";
import { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import type { AgentSnapshotPayload, SessionOutboundMessage } from "@getpaseo/protocol/messages";
import { createDaemonTestContext, type DaemonTestContext } from "../test-utils/index.js";
import { ThrottledProxy } from "../test-utils/throttled-proxy.js";
import { createTestLogger } from "../../test-utils/test-logger.js";
import { AgentStorage } from "../agent/agent-storage.js";
import {
  HostSyncCursors,
  type SyncCursorClient,
} from "../../../../app/src/runtime/sync-cursors/index.js";

/**
 * The resume race (overhaul A8) through the real daemon, the real DaemonClient and the app's real
 * HostSyncCursors, over the lab's bad3g link (test-utils/throttled-proxy). 250 agents: three
 * snapshot pages. Each test restarts the daemon on the same home, so the heads log has a new
 * epoch and the phone's stored cursor answers with a snapshot.
 *
 * MOUNT selects the order host-runtime mounts the receiver in: "before" connect (created clients
 * since A8) or "after" (a reused probe, and every client before A8).
 */

const AGENTS = Number(process.env.A8_AGENTS ?? 250);
const BAD3G = { rttMs: 300, loss: 0.05, bitsPerSecond: 750_000 };
const repoTmp = path.resolve(__dirname, "../../../../../../.test-tmp-resume-race");

interface Cursor {
  e: string;
  s: number;
}

let home: string;
let cwd: string;
let port = 0;
let ctx: DaemonTestContext | null = null;
let proxy: ThrottledProxy | null = null;
let proxyPort = 0;
const clients: DaemonClient[] = [];

async function startDaemon(): Promise<DaemonTestContext> {
  const started = await createDaemonTestContext({
    paseoHomeRoot: home,
    cleanup: false,
    ...(port ? { listenPort: port } : {}),
  });
  port = started.daemon.port;
  return started;
}

beforeAll(async () => {
  rmSync(repoTmp, { recursive: true, force: true });
  mkdirSync(repoTmp, { recursive: true });
  home = mkdtempSync(path.join(repoTmp, "home-"));
  cwd = mkdtempSync(path.join(repoTmp, "cwd-"));
  // One real agent, then its stored record copied: the daemon loads them all on the next start.
  const seed = await startDaemon();
  const first = await seed.client.createAgent({ provider: "codex", cwd, title: "Task 0" });
  await seed.cleanup();
  const storage = new AgentStorage(path.join(home, ".paseo", "agents"), createTestLogger());
  const record = await storage.get(first.id);
  if (!record) throw new Error("seed agent not stored");
  for (let i = 1; i < AGENTS; i++) {
    const id = `${first.id.slice(0, -4)}${String(i).padStart(4, "0")}`;
    await storage.upsert({ ...record, id, title: `Task ${i}`, owner: undefined });
  }
  await storage.flush();
}, 300_000);

afterEach(async () => {
  await Promise.all(clients.splice(0).map((client) => client.close()));
  await proxy?.close();
  proxy = null;
  await ctx?.cleanup();
  ctx = null;
}, 60_000);

afterAll(() => {
  rmSync(repoTmp, { recursive: true, force: true });
});

async function waitFor(check: () => boolean, label: string, timeoutMs = 60_000): Promise<void> {
  const until = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > until) throw new Error(`timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

/** The phone side: HostSyncCursors over a real DaemonClient, its heads table and its counts. */
class Phone {
  readonly table = new Map<string, AgentSnapshotPayload>();
  readonly commits: Array<{ count: number; replace: boolean }> = [];
  /** Agents dropped from the table that the daemon still lists (each cleared a draft before A8). */
  readonly wrongfulDrops: string[] = [];
  /** Heads requests: the hello's rs and every sync.pull.request that names heads. */
  headsRequests = 0;
  /** Answers still owed: one heads message per pull that names heads. */
  owed = 0;
  helloAnswered = false;
  cursor: Cursor | null;
  readonly client: DaemonClient;
  readonly sync: HostSyncCursors;
  private detach: (() => void) | null = null;

  constructor(
    stored: Cursor | null,
    private readonly listed: () => Set<string>,
  ) {
    this.cursor = stored;
    this.sync = new HostSyncCursors({
      readStoredCursors: async () => new Map(stored ? [["heads", stored]] : []),
      commitHeadsCursor: (cursor) => {
        this.cursor = cursor;
      },
      applyHeads: ({ heads, removed, replace }) => {
        this.commits.push({ count: heads.length, replace });
        const gone = new Set(removed);
        if (replace) {
          const keep = new Set(heads.map((head) => head.id));
          for (const id of this.table.keys()) if (!keep.has(id)) gone.add(id);
        }
        const daemonList = this.listed();
        for (const id of gone) {
          if (this.table.delete(id) && daemonList.has(id)) this.wrongfulDrops.push(id);
        }
        for (const head of heads) this.table.set(head.id, head);
      },
      applyChat: () => {},
      loadedChats: () => [],
    });
    this.client = new DaemonClient({
      url: `ws://127.0.0.1:${proxyPort}/ws`,
      clientId: `race-${Math.random()}`,
      clientType: "mobile",
      reconnect: { enabled: true },
      capabilities: { sync_cursors: true } as never,
      resumeCursors: () => {
        this.headsRequests += 1;
        return this.sync.resumeCursors();
      },
    });
    clients.push(this.client);
    this.client.subscribeRawMessages((message) => this.count(message));
  }

  /** What host-runtime hands to HostSyncCursors.attach: the client, with its pulls counted. */
  private syncClient(): SyncCursorClient {
    const client = this.client;
    return {
      subscribeRawMessages: (handler) => client.subscribeRawMessages(handler),
      getLastServerInfoMessage: () => client.getLastServerInfoMessage(),
      subscribeConnectionStatus: (listener) => client.subscribeConnectionStatus(listener),
      sendSyncPull: (request) => {
        if ("heads" in request.cursors) {
          this.owed += 1;
          if (request.after === undefined) this.headsRequests += 1;
        }
        client.sendSyncPull(request);
      },
    };
  }

  private count(message: SessionOutboundMessage): void {
    if (message.type !== "sync.heads") return;
    if (message.payload.requestId === null) this.helloAnswered = true;
    else this.owed -= 1;
  }

  async connect(mount: "before" | "after"): Promise<void> {
    await this.sync.load();
    if (mount === "before") this.detach = this.sync.attach(this.syncClient());
    await this.client.connect();
    if (mount === "after") this.detach = this.sync.attach(this.syncClient());
  }

  /** Every heads request answered and no stream in flight: the table is what the phone keeps. */
  settled(epoch: string): boolean {
    return this.helloAnswered && this.owed === 0 && this.cursor?.e === epoch;
  }

  close(): void {
    this.detach?.();
  }
}

async function daemonHeads(): Promise<string[]> {
  const ids: string[] = [];
  let cursor: string | undefined;
  do {
    const listed = await ctx!.client.fetchAgents({ page: { limit: 200, cursor } });
    ids.push(...listed.entries.map((entry) => entry.agent.id));
    cursor = listed.pageInfo.nextCursor ?? undefined;
  } while (cursor);
  return ids.sort();
}

async function restartedLink(): Promise<{ listed: Set<string>; stale: Cursor }> {
  ctx = await startDaemon();
  proxy = new ThrottledProxy({ host: "127.0.0.1", port }, BAD3G, { seed: 11 });
  proxyPort = await proxy.listen();
  const listed = new Set(await daemonHeads());
  expect(listed.size).toBeGreaterThanOrEqual(AGENTS - 1);
  // The cursor the phone stored before the restart: the old epoch.
  return { listed, stale: { e: "before-restart", s: 400 } };
}

function report(name: string, phone: Phone): Record<string, number> {
  const numbers = {
    headsRequests: phone.headsRequests,
    commits: phone.commits.length,
    bytesDown: proxy!.totals.down,
    bytesUp: proxy!.totals.up,
  };
  console.log(`A8 ${name} bad3g ${MOUNT}: ${JSON.stringify(numbers)}`);
  return numbers;
}

const MOUNT = (process.env.A8_MOUNT ?? "before") as "before" | "after";

test("daemon restart, reconnect with 250 agents: one complete commit, nothing dropped", async () => {
  const { listed, stale } = await restartedLink();
  const phone = new Phone(stale, () => listed);
  await phone.connect(MOUNT);
  const epoch = await waitForEpoch(phone);
  await waitFor(() => phone.settled(epoch), "snapshot committed");
  report("restart-reconnect", phone);
  phone.close();

  const replaces = phone.commits.filter((commit) => commit.replace);
  expect(replaces.length).toBeGreaterThan(0);
  for (const commit of replaces) expect(commit.count).toBe(listed.size);
  expect([...phone.table.keys()].sort()).toEqual([...listed].sort());
  expect(phone.wrongfulDrops).toEqual([]);
}, 120_000);

test("a foreground pull during paging: one complete commit, nothing dropped", async () => {
  const { listed, stale } = await restartedLink();
  const phone = new Phone(stale, () => listed);
  let pulled = false;
  phone.client.subscribeRawMessages((message) => {
    if (message.type !== "sync.heads" || message.payload.next === null || pulled) return;
    pulled = true;
    phone.sync.pull(); // the app returns to the foreground mid-snapshot
  });
  await phone.connect(MOUNT);
  const epoch = await waitForEpoch(phone);
  await waitFor(() => pulled && phone.settled(epoch), "snapshot committed");
  report("foreground-pull", phone);
  phone.close();

  for (const commit of phone.commits.filter((c) => c.replace)) {
    expect(commit.count).toBe(listed.size);
  }
  expect([...phone.table.keys()].sort()).toEqual([...listed].sort());
  expect(phone.wrongfulDrops).toEqual([]);
}, 120_000);

test("another device deletes an agent during paging: it goes, the rest stay", async () => {
  const { listed, stale } = await restartedLink();
  const phone = new Phone(stale, () => listed);
  const victim = [...listed].sort()[AGENTS - 10]!; // on the last page
  let deleted: Promise<void> | null = null;
  phone.client.subscribeRawMessages((message) => {
    if (message.type !== "sync.heads" || message.payload.next === null || deleted) return;
    listed.delete(victim);
    deleted = ctx!.client.deleteAgent(victim);
  });
  await phone.connect(MOUNT);
  const epoch = await waitForEpoch(phone);
  await waitFor(() => deleted !== null, "delete sent");
  await deleted;
  await waitFor(
    () => phone.settled(epoch) && !phone.table.has(victim),
    "snapshot committed and the delete applied",
  );
  report("delete-during-paging", phone);
  phone.close();

  expect([...phone.table.keys()].sort()).toEqual(await daemonHeads());
  expect(phone.table.has(victim)).toBe(false);
  expect(phone.wrongfulDrops).toEqual([]);
}, 120_000);

/** The new epoch, from the first heads answer the phone's client receives. */
async function waitForEpoch(phone: Phone): Promise<string> {
  let epoch: string | null = null;
  const stop = phone.client.subscribeRawMessages((message) => {
    if (message.type === "sync.heads") epoch ??= message.payload.cursor.e;
  });
  try {
    await waitFor(
      () => epoch !== null || (phone.cursor !== null && phone.cursor.e !== "before-restart"),
      "first heads answer",
    );
  } finally {
    stop();
  }
  return epoch ?? phone.cursor!.e;
}
