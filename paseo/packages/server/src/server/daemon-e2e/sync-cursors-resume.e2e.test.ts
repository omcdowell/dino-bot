import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, test } from "vitest";
import { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import type { AgentSnapshotPayload, SessionOutboundMessage } from "@getpaseo/protocol/messages";
import { createDaemonTestContext, type DaemonTestContext } from "../test-utils/index.js";
import { ThrottledProxy } from "../test-utils/throttled-proxy.js";

/**
 * Journey J3 with sync_cursors on (R9, AR1 §3.2/§3.4): a client holding cursors loses its link for
 * BLACKOUT_MS while a chat keeps writing, a head changes and another is archived; on reconnect
 * the hello carries resume{cursors} and the daemon answers with deltas only. The client's replica
 * ends equal to the daemon: no gaps, no duplicates, no snapshot, no per-screen fetch.
 *
 * The link is test-utils/throttled-proxy (user-space netem: RTT, loss as retransmit stalls,
 * bandwidth, blackhole), set to the bad3g profile of the lab (300 ms RTT, 5% loss, 750 kbit/s).
 * R0's container lab was not on next when this was written.
 */

const BLACKOUT_MS = Number(process.env.J3_BLACKOUT_MS ?? 10_000);
const BAD3G = { rttMs: 300, loss: 0.05, bitsPerSecond: 750_000 };

let ctx: DaemonTestContext;
let proxy: ThrottledProxy;
let cwd: string;
const clients: DaemonClient[] = [];

beforeEach(async () => {
  ctx = await createDaemonTestContext();
  proxy = new ThrottledProxy({ host: "127.0.0.1", port: ctx.daemon.port }, BAD3G, { seed: 9 });
  cwd = mkdtempSync(path.join(tmpdir(), "j3-sync-"));
});

afterEach(async () => {
  await Promise.all(clients.splice(0).map((client) => client.close()));
  await proxy.close();
  await ctx.cleanup();
  rmSync(cwd, { recursive: true, force: true });
}, 60_000);

interface Cursor {
  e: string;
  s: number;
}

/** What R10 keeps in phone.sqlite, reduced to what J3 checks. */
class Replica {
  heads = new Map<string, AgentSnapshotPayload>();
  headsCursor: Cursor | null = null;
  chat = new Map<string, number[]>();
  chatCursor = new Map<string, Cursor>();
  answers: Array<{ kind: string; reason?: string; requestId: string | null }> = [];
  /** Rows received again unchanged (same seqStart and seqEnd): a resume must not send these. */
  repeats = 0;
  private seen = new Set<string>();
  chatPages: Array<{ agentId: string; direction: string; reset: boolean; count: number }> = [];

  cursors(): Record<string, Cursor | null> {
    const out: Record<string, Cursor | null> = { heads: this.headsCursor };
    for (const agentId of this.chat.keys()) {
      out[`chat:${agentId}`] = this.chatCursor.get(agentId) ?? null;
    }
    return out;
  }

  apply(message: SessionOutboundMessage): void {
    if (message.type === "sync.heads") {
      const p = message.payload;
      this.answers.push({ kind: p.kind, reason: p.reason, requestId: p.requestId });
      if (p.kind === "snapshot" && p.next === null && p.heads.length >= 0) this.heads.clear();
      for (const head of p.heads) this.heads.set(head.id, head);
      for (const id of p.removed) this.heads.delete(id);
      this.headsCursor = p.cursor;
      return;
    }
    if (message.type === "fetch_agent_timeline_response") {
      const p = message.payload;
      if (!p.requestId.startsWith("sync:")) return;
      this.chatPages.push({
        agentId: p.agentId,
        direction: p.direction,
        reset: p.reset,
        count: p.entries.length,
      });
      // A projected row can grow after it was sent (seqEnd moves): upsert by seqStart.
      const seqs = p.reset ? [] : (this.chat.get(p.agentId) ?? []);
      for (const entry of p.entries) {
        const id = `${p.agentId}:${entry.seqStart}-${entry.seqEnd}`;
        if (this.seen.has(id) && !p.reset) this.repeats++;
        this.seen.add(id);
        if (!seqs.includes(entry.seqStart)) seqs.push(entry.seqStart);
      }
      seqs.sort((a, b) => a - b);
      this.chat.set(p.agentId, seqs);
      if (p.endCursor) this.chatCursor.set(p.agentId, { e: p.endCursor.epoch, s: p.endCursor.seq });
    }
  }
}

function syncClient(replica: Replica, capable: boolean): DaemonClient {
  const client = new DaemonClient({
    url: `ws://127.0.0.1:${proxyPort}/ws`,
    clientId: `j3-${capable}-${Math.random()}`,
    reconnect: { enabled: true },
    capabilities: { sync_cursors: capable } as never,
    resumeCursors: () => replica.cursors(),
  });
  client.subscribeRawMessages((message) => replica.apply(message));
  clients.push(client);
  return client;
}

let proxyPort = 0;

/** Alternating turns, so every write is its own projected row. */
function row(text: string, i: number): never {
  return { type: i % 2 === 0 ? "user_message" : "assistant_message", text } as never;
}

async function waitFor(check: () => boolean, label: string, timeoutMs = 30_000): Promise<void> {
  const until = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > until) throw new Error(`timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

test("J3: resume after a blackout with cursors: deltas only, no gaps, no duplicates", async () => {
  proxyPort = await proxy.listen();
  const manager = ctx.daemon.daemon.agentManager;
  const chat = await ctx.client.createAgent({ provider: "codex", cwd, title: "streaming chat" });
  const renamed = await ctx.client.createAgent({ provider: "codex", cwd, title: "old title" });
  const archived = await ctx.client.createAgent({ provider: "codex", cwd, title: "to archive" });
  for (let i = 0; i < 12; i++) {
    await manager.appendTimelineItem(chat.id, row(`before ${i}`, i));
  }

  // First connect: no cursors yet, so the daemon answers with a heads snapshot and the chat tail.
  const replica = new Replica();
  replica.chat.set(chat.id, []);
  const app = syncClient(replica, true);
  const connectStarted = Date.now();
  await app.connect();
  expect(app.getLastServerInfoMessage()?.features?.syncCursors).toBe(true);
  await waitFor(
    () => replica.headsCursor !== null && (replica.chat.get(chat.id)?.length ?? 0) > 0,
    "first answer",
  );
  const firstPaintMs = Date.now() - connectStarted;
  expect(replica.answers[0]).toMatchObject({ kind: "snapshot", reason: "no_cursor" });
  expect(replica.heads.has(renamed.id) && replica.heads.has(archived.id)).toBe(true);
  const chatBefore = [...replica.chat.get(chat.id)!];

  // Blackout mid-stream: the socket looks open, nothing arrives. The chat keeps writing, one head
  // is renamed and one archived.
  proxy.blackhole();
  const blackoutStarted = Date.now();
  const writer = (async () => {
    for (let i = 0; i < 30; i++) {
      await manager.appendTimelineItem(chat.id, row(`during ${i}`, i));
      await new Promise((resolve) => setTimeout(resolve, BLACKOUT_MS / 40));
    }
  })();
  await manager.setTitle(renamed.id, "new title");
  await ctx.client.archiveAgent(archived.id);
  await writer;
  while (Date.now() - blackoutStarted < BLACKOUT_MS) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  // The path comes back as a new connection (the phone changed network): the old socket dies.
  const answersBefore = replica.answers.length;
  const pagesBefore = replica.chatPages.length;
  proxy.resetCounters();
  proxy.dropAll();
  proxy.restore();
  const resumeStarted = Date.now();

  await waitFor(
    () =>
      replica.answers.length > answersBefore &&
      replica.chatPages.length > pagesBefore &&
      replica.heads.get(renamed.id)?.title === "new title",
    "resume answer",
  );
  const resumeMs = Date.now() - resumeStarted;

  // Deltas, not snapshots.
  const resumeAnswers = replica.answers.slice(answersBefore);
  expect(resumeAnswers[0]).toMatchObject({ kind: "delta", requestId: null });
  expect(replica.chatPages.slice(pagesBefore)[0]).toMatchObject({
    direction: "after",
    reset: false,
  });

  // The replica equals the daemon: every chat row once, in order, no gaps.
  const server = await ctx.client.fetchAgentTimeline(chat.id, { direction: "tail", limit: 0 });
  const serverSeqs = server.entries.map((entry) => entry.seqStart);
  const seqs = replica.chat.get(chat.id)!;
  expect(replica.repeats).toBe(0);
  expect(seqs).toEqual(serverSeqs);
  expect(seqs.length).toBe(chatBefore.length + 30);
  expect(replica.heads.has(archived.id)).toBe(false);
  expect(replica.heads.get(renamed.id)?.title).toBe("new title");

  console.log(
    `J3 sync_cursors bad3g: first answer ${firstPaintMs} ms; blackout ${BLACKOUT_MS} ms; ` +
      `resume ${resumeMs} ms (reconnect + deltas); rows ${chatBefore.length}+30; ` +
      `resume bytes down ${proxy.totals.down} up ${proxy.totals.up}`,
  );
}, 90_000);

test("without sync_cursors the hello rs is ignored and old messages are served", async () => {
  proxyPort = await proxy.listen();
  proxy.setProfile({});
  const replica = new Replica();
  const old = syncClient(replica, false);
  await old.connect();
  expect(old.getLastServerInfoMessage()?.features?.syncCursors).toBeUndefined();
  const agents = await old.fetchAgents();
  expect(Array.isArray(agents.entries)).toBe(true);
  expect(replica.answers).toEqual([]);
});

test("rollback: PASEO_SYNC_CURSORS=0 turns the feature off for capable clients", async () => {
  proxyPort = await proxy.listen();
  proxy.setProfile({});
  const previous = process.env.PASEO_SYNC_CURSORS;
  process.env.PASEO_SYNC_CURSORS = "0";
  try {
    const replica = new Replica();
    const app = syncClient(replica, true);
    await app.connect();
    expect(app.getLastServerInfoMessage()?.features?.syncCursors).toBeUndefined();
    const agents = await app.fetchAgents();
    expect(Array.isArray(agents.entries)).toBe(true);
    expect(replica.answers).toEqual([]);
  } finally {
    if (previous === undefined) delete process.env.PASEO_SYNC_CURSORS;
    else process.env.PASEO_SYNC_CURSORS = previous;
  }
});
