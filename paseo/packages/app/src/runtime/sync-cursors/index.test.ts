import { describe, expect, it } from "vitest";
import type { AgentSnapshotPayload, SessionOutboundMessage } from "@getpaseo/protocol/messages";
import { HostSyncCursors, type SyncChatPage, type SyncCursorClient } from "./index";

interface Cursor {
  e: string;
  s: number;
}

function head(id: string, title = id): AgentSnapshotPayload {
  return { id, title } as unknown as AgentSnapshotPayload;
}

function headsMessage(payload: {
  requestId?: string | null;
  kind: "delta" | "snapshot";
  reason?: "no_cursor" | "epoch" | "too_old" | "ahead";
  cursor: Cursor;
  heads?: AgentSnapshotPayload[];
  removed?: string[];
  next?: string | null;
}): SessionOutboundMessage {
  return {
    type: "sync.heads",
    payload: {
      requestId: payload.requestId ?? null,
      kind: payload.kind,
      ...(payload.reason ? { reason: payload.reason } : {}),
      cursor: payload.cursor,
      heads: payload.heads ?? [],
      removed: payload.removed ?? [],
      next: payload.next ?? null,
    },
  } as SessionOutboundMessage;
}

function chatMessage(agentId: string, requestId: string, reset: boolean): SessionOutboundMessage {
  return {
    type: "fetch_agent_timeline_response",
    payload: { requestId, agentId, reset, entries: [] },
  } as unknown as SessionOutboundMessage;
}

/** A table of heads and a stored cursor, as the phone store holds them. */
function harness(
  options: { stored?: Map<string, Cursor>; syncCursors?: boolean; status?: string } = {},
) {
  const table = new Map<string, AgentSnapshotPayload>();
  const log: string[] = [];
  const pulls: Array<{
    requestId: string;
    cursors: Record<string, Cursor | null>;
    after?: string;
  }> = [];
  const chats: SyncChatPage[] = [];
  let storedHeads: Cursor | null = options.stored?.get("heads") ?? null;
  let handler: ((message: SessionOutboundMessage) => void) | null = null;
  let status: { status: string } = { status: options.status ?? "connected" };
  const statusListeners = new Set<(state: { status: string }) => void>();
  const setStatus = (next: { status: string }) => {
    status = next;
    for (const listener of statusListeners) listener(next);
  };
  let requestCount = 0;
  const sync = new HostSyncCursors({
    readStoredCursors: async () => options.stored ?? new Map(),
    commitHeadsCursor: (cursor) => {
      log.push(`cursor ${cursor?.e}:${cursor?.s}`);
      storedHeads = cursor;
    },
    applyHeads: ({ heads, removed, replace }) => {
      log.push(`apply ${heads.length}/${removed.length}${replace ? " replace" : ""}`);
      if (replace) table.clear();
      for (const row of heads) table.set(row.id, row);
      for (const id of removed) table.delete(id);
    },
    applyChat: (page) => chats.push(page),
    loadedChats: () => [
      { agentId: "open", cursor: { e: "t", s: 7 } },
      { agentId: "fresh", cursor: null },
    ],
    createRequestId: () => `req-${++requestCount}`,
  });
  const client: SyncCursorClient = {
    subscribeRawMessages: (next) => {
      handler = next;
      return () => {
        handler = null;
      };
    },
    sendSyncPull: (request) => pulls.push(request),
    getLastServerInfoMessage: () =>
      status.status === "connected"
        ? { features: { syncCursors: options.syncCursors ?? true } }
        : null,
    subscribeConnectionStatus: (listener) => {
      statusListeners.add(listener);
      listener(status);
      return () => statusListeners.delete(listener);
    },
  };
  /** DaemonClient (re)connect: "connecting", the hello reads rs, then "connected". */
  const connect = () => {
    setStatus({ status: "connecting" });
    const rs = sync.resumeCursors();
    setStatus({ status: "connected" });
    return rs;
  };
  return {
    sync,
    table,
    log,
    pulls,
    chats,
    client,
    storedHeads: () => storedHeads,
    connect,
    send: (message: SessionOutboundMessage) => handler?.(message),
  };
}

describe("HostSyncCursors (R9 client contract)", () => {
  it("sends the stored heads cursor and the loaded chats in the hello", async () => {
    const h = harness({ stored: new Map([["heads", { e: "d1", s: 40 }]]) });
    await h.sync.load();
    expect(h.sync.resumeCursors()).toEqual({
      heads: { e: "d1", s: 40 },
      "chat:open": { e: "t", s: 7 },
      "chat:fresh": null,
    });
  });

  it("upserts a delta by id, deletes removed, and stores the cursor only after applying", async () => {
    const h = harness();
    h.sync.attach(h.client);
    h.table.set("gone", head("gone"));
    h.table.set("a", head("a", "old"));
    h.send(
      headsMessage({
        kind: "delta",
        cursor: { e: "d1", s: 5 },
        heads: [head("a", "new")],
        removed: ["gone"],
      }),
    );
    expect(h.log.slice(-2)).toEqual(["apply 1/1", "cursor d1:5"]);
    expect([...h.table.keys()]).toEqual(["a"]);
    expect((h.table.get("a") as unknown as { title: string }).title).toBe("new");
    expect(h.sync.resumeCursors().heads).toEqual({ e: "d1", s: 5 });
  });

  it("pages a snapshot with sync.pull.request and replaces the table with the union at the end", async () => {
    const h = harness();
    h.sync.attach(h.client);
    // The attach pull took req-1.
    h.pulls.length = 0;
    h.table.set("stale", head("stale"));
    const cursor = { e: "d2", s: 9 };
    h.send(
      headsMessage({
        kind: "snapshot",
        reason: "no_cursor",
        cursor,
        heads: [head("a")],
        next: "a",
      }),
    );
    // Nothing applied and no cursor stored until the last page.
    expect(h.log).toEqual([]);
    expect(h.pulls).toEqual([{ requestId: "req-2", cursors: { heads: cursor }, after: "a" }]);
    h.send(
      headsMessage({ requestId: "req-2", kind: "snapshot", cursor, heads: [head("b")], next: "b" }),
    );
    expect(h.pulls[1]).toEqual({ requestId: "req-2", cursors: { heads: cursor }, after: "b" });
    h.send(
      headsMessage({
        requestId: "req-2",
        kind: "snapshot",
        cursor,
        heads: [head("c")],
        next: null,
      }),
    );
    expect(h.log).toEqual(["apply 3/0 replace", "cursor d2:9"]);
    expect([...h.table.keys()].sort()).toEqual(["a", "b", "c"]);
    expect(h.storedHeads()).toEqual(cursor);
  });

  it("a new daemon epoch answers with a snapshot that replaces the table", async () => {
    const h = harness({ stored: new Map([["heads", { e: "old", s: 100 }]]) });
    await h.sync.load();
    h.sync.attach(h.client);
    h.table.set("deleted-while-down", head("deleted-while-down"));
    h.send(
      headsMessage({
        kind: "snapshot",
        reason: "epoch",
        cursor: { e: "new", s: 0 },
        heads: [head("a")],
      }),
    );
    expect([...h.table.keys()]).toEqual(["a"]);
    expect(h.sync.resumeCursors().heads).toEqual({ e: "new", s: 0 });
  });

  it("drops a snapshot cut short by a reconnect: the stored cursor still covers the table", async () => {
    const h = harness({ stored: new Map([["heads", { e: "d1", s: 3 }]]) });
    await h.sync.load();
    h.sync.attach(h.client);
    h.send(
      headsMessage({
        kind: "snapshot",
        reason: "too_old",
        cursor: { e: "d1", s: 50 },
        heads: [head("a")],
        next: "a",
      }),
    );
    // Reconnect: the client reads the cursors again for its hello.
    expect(h.connect().heads).toEqual({ e: "d1", s: 3 });
    // The answer to the new hello is a fresh first page, not a continuation.
    h.send(
      headsMessage({
        kind: "snapshot",
        reason: "too_old",
        cursor: { e: "d1", s: 51 },
        heads: [head("x")],
      }),
    );
    expect(h.log).toEqual(["apply 1/0 replace", "cursor d1:51"]);
  });

  it("routes sync:<agentId> chat answers to the timeline and ignores other timeline responses", () => {
    const h = harness();
    h.sync.attach(h.client);
    h.send(chatMessage("open", "sync:open", false));
    h.send(chatMessage("other", "req-from-screen", false));
    h.send(chatMessage("stale", "sync:stale", true));
    expect(h.chats.map((page) => [page.agentId, page.reset])).toEqual([
      ["open", false],
      ["stale", true],
    ]);
    expect(h.sync.chatAnswered("open")).toBe(true);
    expect(h.sync.chatAnswered("other")).toBe(false);
  });

  it("attached before connect, the hello asks and attach does not pull", () => {
    const h = harness({ status: "idle" });
    h.sync.attach(h.client);
    expect(h.connect()).toMatchObject({ heads: null });
    expect(h.pulls).toEqual([]);
    // A foreground before the answer: heads are already asked for; the chats go again.
    h.sync.pull();
    expect(h.pulls.map((p) => Object.keys(p.cursors))).toEqual([["chat:open", "chat:fresh"]]);
  });

  it("a probe's hello (another client) leaves the attached socket's stream alone", () => {
    const h = harness();
    h.sync.attach(h.client);
    h.pulls.length = 0;
    const cursor = { e: "d2", s: 9 };
    h.send(
      headsMessage({
        kind: "snapshot",
        reason: "no_cursor",
        cursor,
        heads: [head("a")],
        next: "a",
      }),
    );
    h.sync.resumeCursors(); // a probe of another connection says hello
    h.send(headsMessage({ requestId: "req-2", kind: "snapshot", cursor, heads: [head("b")] }));
    expect(h.log).toEqual(["apply 2/0 replace", "cursor d2:9"]);
  });

  it("pulls on attach and on foreground only when the daemon has syncCursors", () => {
    const on = harness();
    on.sync.attach(on.client);
    expect(on.pulls).toHaveLength(1);
    expect(on.pulls[0]?.cursors).toMatchObject({ heads: null, "chat:open": { e: "t", s: 7 } });
    const off = harness({ syncCursors: false });
    off.sync.attach(off.client);
    expect(off.sync.pull()).toBe(false);
    expect(off.pulls).toHaveLength(0);
  });
});
