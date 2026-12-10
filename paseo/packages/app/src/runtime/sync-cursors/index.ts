import type { AgentSnapshotPayload, SessionOutboundMessage } from "@getpaseo/protocol/messages";
import { AppState } from "react-native";
import type { SyncCursor } from "@/runtime/replica-cache";

/**
 * R10: the phone side of sync_cursors (R9 contract, AR1 §3.2). One instance per host.
 *
 * - The hello carries `rs`: the stored heads cursor and the cursor of every chat this device has
 *   loaded (the open chats first), read on every (re)connect.
 * - sync.heads deltas are upserted by id and `removed` deleted; a snapshot is paged (the next page
 *   asked with sync.pull.request `after`) and replaces the table with the union of its pages once
 *   the last one is in. An epoch change answers with a snapshot; that is expected.
 * - A chat answer is fetch_agent_timeline_response with requestId "sync:<agentId>": `reset:false`
 *   pages are upserted by seqStart, `reset:true` (no or stale cursor) replaces the chat with the tail.
 * - A cursor is stored only after its rows are applied, in the same store transaction.
 */

export const HEADS_KEY = "heads";
export const CHAT_KEY_PREFIX = "chat:";
export const SYNC_CHAT_REQUEST_PREFIX = "sync:";
/** Chats named in one hello at most: the open ones first, then the most recently loaded. */
export const MAX_RESUME_CHATS = 10;

type SyncHeadsPayload = Extract<SessionOutboundMessage, { type: "sync.heads" }>["payload"];
export type SyncChatPage = Extract<
  SessionOutboundMessage,
  { type: "fetch_agent_timeline_response" }
>["payload"];

export interface SyncCursorClient {
  subscribeRawMessages(handler: (message: SessionOutboundMessage) => void): () => void;
  sendSyncPull(request: {
    requestId: string;
    cursors: Record<string, SyncCursor | null>;
    after?: string;
  }): void;
  getLastServerInfoMessage(): { features?: { syncCursors?: boolean } } | null;
}

export interface HostSyncCursorsDeps {
  /** Stored cursors of this host ("heads", "chat:<id>"). */
  readStoredCursors(): Promise<Map<string, SyncCursor>>;
  /** Queues the heads cursor with the row changes just applied (one store transaction). */
  commitHeadsCursor(cursor: SyncCursor | null): void;
  /**
   * Applies heads: upserts by id and deletes `removed`; with `replace`, every head not in `heads`
   * goes too (the union of a snapshot's pages).
   */
  applyHeads(input: { heads: AgentSnapshotPayload[]; removed: string[]; replace: boolean }): void;
  /** Applies a chat answer (upsert by seqStart, or replace on reset). Its cursor goes with its rows. */
  applyChat(page: SyncChatPage): void;
  /** Chats whose log is loaded in memory with their end cursor, open chats first. */
  loadedChats(): Array<{ agentId: string; cursor: SyncCursor | null }>;
  createRequestId?: () => string;
}

interface PendingSnapshot {
  cursor: SyncCursor;
  requestId: string;
  heads: Map<string, AgentSnapshotPayload>;
}

let nextRequest = 0;
function defaultRequestId(): string {
  nextRequest += 1;
  return `sync-pull-${Date.now().toString(36)}-${nextRequest}`;
}

export class HostSyncCursors {
  private headsCursor: SyncCursor | null = null;
  private loaded: Promise<void> | null = null;
  private pending: PendingSnapshot | null = null;
  private client: SyncCursorClient | null = null;
  private readonly answeredChats = new Set<string>();

  constructor(private readonly deps: HostSyncCursorsDeps) {}

  /** Reads the stored heads cursor once; resumeCursors sends none until this has finished. */
  load(): Promise<void> {
    this.loaded ??= (async () => {
      try {
        const stored = await this.deps.readStoredCursors();
        // A heads answer applied while loading is newer than what was stored.
        if (this.headsCursor === null) this.headsCursor = stored.get(HEADS_KEY) ?? null;
      } catch {
        // No stored cursor: the hello asks for a snapshot.
      }
    })();
    return this.loaded;
  }

  /** The hello `rs` (read by the client on every (re)connect). */
  resumeCursors(): Record<string, SyncCursor | null> {
    // A snapshot cut short by the reconnect is dropped: the stored cursor still covers the table.
    this.pending = null;
    this.answeredChats.clear();
    const rs: Record<string, SyncCursor | null> = { [HEADS_KEY]: this.headsCursor };
    for (const chat of this.deps.loadedChats().slice(0, MAX_RESUME_CHATS)) {
      rs[`${CHAT_KEY_PREFIX}${chat.agentId}`] = chat.cursor;
    }
    return rs;
  }

  /** The heads cursor this device holds (null before the first applied answer). */
  storedHeadsCursor(): SyncCursor | null {
    return this.headsCursor;
  }

  /** True once this connection's resume answered the chat (its catch-up fetch is not needed). */
  chatAnswered(agentId: string): boolean {
    return this.answeredChats.has(agentId);
  }

  attach(client: SyncCursorClient): () => void {
    this.client = client;
    this.pending = null;
    const unsubscribe = client.subscribeRawMessages((message) => this.receive(message));
    // A client that said hello before this attached (a reused probe has no resumeCursors): ask
    // now, or nothing arrives until the next reconnect.
    this.pull();
    return () => {
      unsubscribe();
      if (this.client === client) this.client = null;
      this.pending = null;
    };
  }

  /** Asks for everything since the stored cursors (an app foreground). */
  pull(): boolean {
    const client = this.client;
    if (!client || client.getLastServerInfoMessage()?.features?.syncCursors !== true) return false;
    const { [HEADS_KEY]: heads, ...chats } = this.resumeCursors();
    client.sendSyncPull({
      requestId: (this.deps.createRequestId ?? defaultRequestId)(),
      cursors: { [HEADS_KEY]: heads ?? null, ...chats },
    });
    return true;
  }

  receive(message: SessionOutboundMessage): void {
    if (message.type === "sync.heads") {
      this.receiveHeads(message.payload);
      return;
    }
    if (
      message.type === "fetch_agent_timeline_response" &&
      message.payload.requestId.startsWith(SYNC_CHAT_REQUEST_PREFIX)
    ) {
      this.answeredChats.add(message.payload.agentId);
      this.deps.applyChat(message.payload);
    }
  }

  private receiveHeads(payload: SyncHeadsPayload): void {
    if (payload.kind === "delta") {
      // A delta is answered from a cursor this device applied; a snapshot in flight was dropped.
      this.pending = null;
      this.deps.applyHeads({ heads: payload.heads, removed: payload.removed, replace: false });
      this.storeHeadsCursor(payload.cursor);
      return;
    }
    const continues =
      this.pending !== null &&
      payload.requestId === this.pending.requestId &&
      sameCursor(this.pending.cursor, payload.cursor);
    if (!continues) {
      this.pending = {
        cursor: payload.cursor,
        requestId: (this.deps.createRequestId ?? defaultRequestId)(),
        heads: new Map(),
      };
    }
    const pending = this.pending!;
    for (const head of payload.heads) pending.heads.set(head.id, head);
    if (payload.next !== null) {
      this.client?.sendSyncPull({
        requestId: pending.requestId,
        cursors: { [HEADS_KEY]: pending.cursor },
        after: payload.next,
      });
      return;
    }
    this.pending = null;
    this.deps.applyHeads({ heads: [...pending.heads.values()], removed: [], replace: true });
    this.storeHeadsCursor(pending.cursor);
  }

  private storeHeadsCursor(cursor: SyncCursor): void {
    this.headsCursor = cursor;
    this.deps.commitHeadsCursor(cursor);
  }
}

function sameCursor(left: SyncCursor, right: SyncCursor): boolean {
  return left.e === right.e && left.s === right.s;
}

const hosts = new Map<string, HostSyncCursors>();

export function registerHostSyncCursors(serverId: string, sync: HostSyncCursors | null): void {
  if (sync) hosts.set(serverId, sync);
  else hosts.delete(serverId);
}

export function getHostSyncCursors(serverId: string): HostSyncCursors | null {
  return hosts.get(serverId) ?? null;
}

export function pullAllHostSyncCursors(): void {
  for (const sync of hosts.values()) sync.pull();
}

let foregroundPull: (() => void) | null = null;

/** Contract item 6: on every return to the foreground, pull every connected host once. */
export function startSyncCursorsForegroundPull(): () => void {
  if (foregroundPull) return foregroundPull;
  let last = AppState.currentState;
  const subscription = AppState.addEventListener("change", (next) => {
    if (next === "active" && last !== "active") pullAllHostSyncCursors();
    last = next;
  });
  foregroundPull = () => {
    subscription.remove();
    foregroundPull = null;
  };
  return foregroundPull;
}
