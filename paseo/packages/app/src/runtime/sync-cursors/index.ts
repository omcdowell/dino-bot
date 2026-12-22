import type { AgentSnapshotPayload, SessionOutboundMessage } from "@getpaseo/protocol/messages";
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
  /** Called at once with the current state; every state but "connected" ends the socket. */
  subscribeConnectionStatus(listener: (state: { status: string }) => void): () => void;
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
  /** The continuation id this stream's later pages carry. */
  requestId: string;
  heads: Map<string, AgentSnapshotPayload>;
}

let nextRequest = 0;
function defaultRequestId(): string {
  nextRequest += 1;
  return `sync-pull-${Date.now().toString(36)}-${nextRequest}`;
}

/**
 * One heads snapshot stream at a time (overhaul A8). A stream starts with a first page (the
 * answer to a hello, a pull or a watch flush) and continues with the pages this device asks for
 * under its own continuation id. Its union is applied with `replace` only once its last page is
 * in. A newer first page replaces the stream in flight (that one is dropped, never committed);
 * a continuation of a dropped stream is ignored. A pull or a delta never cuts a stream: a pull
 * leaves heads out while one is in flight, and a delta is applied without storing its cursor (the
 * table is not a full snapshot until the stream ends; the daemon's watch after the last page sends
 * what changed since the snapshot's cursor).
 */
export class HostSyncCursors {
  private headsCursor: SyncCursor | null = null;
  private loaded: Promise<void> | null = null;
  private pending: PendingSnapshot | null = null;
  /** Continuation ids sent on this socket: their pages are never the start of a stream. */
  private readonly continuations = new Set<string>();
  /** A heads request whose answer has not arrived (requestId null: the hello's). */
  private awaiting: { requestId: string | null } | null = null;
  private client: SyncCursorClient | null = null;
  /**
   * This socket's "connecting" was seen while attached, so its hello read rs from here and its
   * answer comes without a pull.
   */
  private helloAsked = false;
  /** A heads answer arrived on this socket. */
  private answered = false;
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

  /**
   * The hello `rs` (read by a client on every (re)connect). It changes nothing here: a probe of
   * another connection says hello too, and the attached socket's state follows its own status.
   */
  resumeCursors(): Record<string, SyncCursor | null> {
    return this.cursorsToSend(true);
  }

  /** The heads cursor this device holds (null before the first applied answer). */
  storedHeadsCursor(): SyncCursor | null {
    return this.headsCursor;
  }

  /** True once this connection's resume answered the chat (its catch-up fetch is not needed). */
  chatAnswered(agentId: string): boolean {
    return this.answeredChats.has(agentId);
  }

  /**
   * Listens to `client`. Attach before connect(): the client does not keep messages for late
   * listeners, so the hello's answer needs a listener when it lands. Every socket of the client
   * (each "connecting") starts clean: a snapshot cut short by a reconnect is dropped (the stored
   * cursor still covers the table). A socket whose "connecting" was seen here sent its hello
   * with rs from here (the client reads rs after "connecting"), so its answer is on the way. A
   * client already connected when attached (a reused probe) said hello unheard: once connected
   * with no heads answer seen, attach pulls.
   */
  attach(client: SyncCursorClient): () => void {
    this.client = client;
    this.resetSocket();
    const unsubscribeMessages = client.subscribeRawMessages((message) => {
      if (this.client === client) this.receive(message);
    });
    const unsubscribeStatus = client.subscribeConnectionStatus((state) => {
      if (this.client !== client) return;
      if (state.status !== "connected") {
        this.resetSocket();
        if (state.status === "connecting") {
          this.helloAsked = true;
          this.awaiting = { requestId: null };
        }
        return;
      }
      if (!this.helloAsked && !this.answered) this.pull();
    });
    return () => {
      unsubscribeMessages();
      unsubscribeStatus();
      if (this.client === client) {
        this.client = null;
        this.resetSocket();
      }
    };
  }

  /**
   * Asks for everything since the stored cursors (an app foreground). Heads are left out while a
   * heads answer is in flight: its stream already covers them.
   */
  pull(): boolean {
    const client = this.client;
    if (!client || client.getLastServerInfoMessage()?.features?.syncCursors !== true) return false;
    const withHeads = this.pending === null && this.awaiting === null;
    const cursors = this.cursorsToSend(withHeads);
    if (Object.keys(cursors).length === 0) return false;
    const requestId = (this.deps.createRequestId ?? defaultRequestId)();
    if (withHeads) this.awaiting = { requestId };
    client.sendSyncPull({ requestId, cursors });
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

  private cursorsToSend(withHeads: boolean): Record<string, SyncCursor | null> {
    const rs: Record<string, SyncCursor | null> = withHeads
      ? { [HEADS_KEY]: this.headsCursor }
      : {};
    for (const chat of this.deps.loadedChats().slice(0, MAX_RESUME_CHATS)) {
      rs[`${CHAT_KEY_PREFIX}${chat.agentId}`] = chat.cursor;
    }
    return rs;
  }

  private resetSocket(): void {
    this.helloAsked = false;
    this.answered = false;
    this.pending = null;
    this.continuations.clear();
    this.awaiting = null;
    this.answeredChats.clear();
  }

  private receiveHeads(payload: SyncHeadsPayload): void {
    this.answered = true;
    if (payload.requestId !== null && this.continuations.has(payload.requestId)) {
      this.receiveContinuation(payload);
      return;
    }
    if (this.awaiting && this.awaiting.requestId === payload.requestId) this.awaiting = null;
    if (payload.kind === "delta") {
      this.deps.applyHeads({ heads: payload.heads, removed: payload.removed, replace: false });
      // Mid-snapshot, the table is not yet whole at any cursor: the snapshot's end stores one.
      if (this.pending === null) this.storeHeadsCursor(payload.cursor);
      return;
    }
    // The first page of a stream; a stream still in flight is dropped (latest wins).
    this.pending = {
      cursor: payload.cursor,
      requestId: (this.deps.createRequestId ?? defaultRequestId)(),
      heads: new Map(),
    };
    this.addPage(payload);
  }

  private receiveContinuation(payload: SyncHeadsPayload): void {
    const pending = this.pending;
    // A page of a dropped stream, or one that does not continue at the stream's cursor.
    if (
      payload.kind !== "snapshot" ||
      pending === null ||
      payload.requestId !== pending.requestId ||
      !sameCursor(pending.cursor, payload.cursor)
    ) {
      return;
    }
    this.addPage(payload);
  }

  private addPage(payload: SyncHeadsPayload): void {
    const pending = this.pending!;
    for (const head of payload.heads) pending.heads.set(head.id, head);
    if (payload.next !== null) {
      this.continuations.add(pending.requestId);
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
