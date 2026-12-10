import { randomUUID } from "node:crypto";
import type { AgentSnapshotPayload, SessionOutboundMessage } from "@getpaseo/protocol/messages";
import { snapshotPage, StreamLog, type SyncCursor } from "@getpaseo/protocol/sync-cursor";
import type { AgentManagerEvent } from "../../agent/agent-manager.js";

/**
 * sync_cursors (R9): the heads collection (one row per agent) as a stream with a sequence, and
 * the per-session answer to resume{cursors}. See AR1 §3.2 and protocol/src/sync-cursor.ts.
 *
 * One HeadsLog per daemon (per AgentManager): every agent_state event, archive and delete records
 * the agent id. Its epoch is new on every daemon start, so a restart answers with a snapshot.
 * Deltas carry the agent's row as it is when the answer is built (upsert by id), so a change made
 * between taking the cursor and listing arrives twice at most, never zero times.
 */

export const HEADS_COLLECTION = "heads";
export const CHAT_COLLECTION_PREFIX = "chat:";
/** fetch_agent_timeline_response requestId prefix of a chat answered from a resume cursor. */
export const SYNC_CHAT_REQUEST_PREFIX = "sync:";
const LOG_CAPACITY = 4096;
const SNAPSHOT_PAGE = 100;
const WATCH_COALESCE_MS = 50;

interface AgentEventSource {
  subscribe(
    callback: (event: AgentManagerEvent) => void,
    options?: { replayState?: boolean },
  ): () => void;
}

export class HeadsLog {
  readonly log: StreamLog<string>;
  private readonly listeners = new Set<() => void>();

  constructor(epoch = randomUUID().slice(0, 8), capacity = LOG_CAPACITY) {
    this.log = new StreamLog<string>({ epoch, capacity });
  }

  touch(agentId: string): void {
    this.log.record(agentId);
    for (const listener of this.listeners) listener();
  }

  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
}

const daemonLogs = new WeakMap<object, HeadsLog>();

/** The heads log if a sync client has created it; nothing can hold a cursor before that. */
export function existingHeadsLog(agentManager: object): HeadsLog | null {
  return daemonLogs.get(agentManager) ?? null;
}

/** The daemon's heads log for this agent manager, subscribed on first use. */
export function headsLogFor(agentManager: AgentEventSource): HeadsLog {
  let heads = daemonLogs.get(agentManager);
  if (!heads) {
    const created = new HeadsLog();
    agentManager.subscribe(
      (event) => {
        if (event.type === "agent_state") created.touch(event.agent.id);
      },
      { replayState: false },
    );
    daemonLogs.set(agentManager, created);
    heads = created;
  }
  return heads;
}

type SyncHeadsMessage = Extract<SessionOutboundMessage, { type: "sync.heads" }>;

export interface HeadsSyncDeps {
  heads: HeadsLog;
  /** The heads rows, as fetch_agents lists them by default. */
  listHeads: () => Promise<AgentSnapshotPayload[]>;
  emit: (message: SyncHeadsMessage) => void;
  /** Answers one chat: the timeline page after the cursor, or the tail when null/stale. */
  fetchChat: (agentId: string, cursor: SyncCursor | null, requestId: string) => Promise<void>;
  onError: (error: unknown) => void;
  pageSize?: number;
  coalesceMs?: number;
}

/** One session's sync state: answers resume/pull and, once caught up, watches the heads log. */
export class HeadsSync {
  private watchCursor: SyncCursor | null = null;
  private flushTimer: ReturnType<typeof setTimeout> | null = null;
  private flushing: Promise<void> = Promise.resolve();
  private readonly unsubscribe: () => void;

  constructor(private readonly deps: HeadsSyncDeps) {
    this.unsubscribe = deps.heads.onChange(() => this.scheduleFlush());
  }

  dispose(): void {
    this.unsubscribe();
    if (this.flushTimer) clearTimeout(this.flushTimer);
    this.flushTimer = null;
    this.watchCursor = null;
  }

  async resume(
    cursors: Record<string, SyncCursor | null>,
    requestId: string | null,
    after?: string,
  ): Promise<void> {
    const work: Promise<void>[] = [];
    for (const [key, cursor] of Object.entries(cursors)) {
      if (key === HEADS_COLLECTION) {
        work.push(this.answerHeads(cursor, requestId, after ?? null));
      } else if (key.startsWith(CHAT_COLLECTION_PREFIX)) {
        const agentId = key.slice(CHAT_COLLECTION_PREFIX.length);
        if (agentId) {
          work.push(this.deps.fetchChat(agentId, cursor, `${SYNC_CHAT_REQUEST_PREFIX}${agentId}`));
        }
      }
      // Unknown collections are skipped: a newer client may ask for more than this daemon has.
    }
    await Promise.all(work);
  }

  private async answerHeads(
    cursor: SyncCursor | null,
    requestId: string | null,
    after: string | null,
  ): Promise<void> {
    const log = this.deps.heads.log;
    // A later page of a snapshot taken at `cursor` (same epoch): keep paging from that cursor.
    if (after !== null && cursor && cursor.e === log.epoch) {
      await this.sendSnapshotPage(cursor, undefined, requestId, after);
      return;
    }
    const answer = log.since(cursor);
    if (answer.kind === "snapshot") {
      await this.sendSnapshotPage(answer.cursor, answer.reason, requestId, null);
      return;
    }
    await this.sendDelta(answer.cursor, answer.changed, answer.removed, requestId);
  }

  private async sendDelta(
    cursor: SyncCursor,
    changed: string[],
    removed: string[],
    requestId: string | null,
  ): Promise<void> {
    const rows = changed.length > 0 ? await this.deps.listHeads() : [];
    const byId = new Map(rows.map((row) => [row.id, row]));
    const heads: AgentSnapshotPayload[] = [];
    const gone = [...removed];
    for (const id of changed) {
      const row = byId.get(id);
      if (row) heads.push(row);
      else gone.push(id); // archived, deleted or now hidden: no longer a head
    }
    this.watchCursor = cursor;
    if (requestId === null && heads.length === 0 && gone.length === 0) return;
    this.deps.emit({
      type: "sync.heads",
      payload: { requestId, kind: "delta", cursor, heads, removed: gone, next: null },
    });
  }

  private async sendSnapshotPage(
    cursor: SyncCursor,
    reason: SyncHeadsMessage["payload"]["reason"],
    requestId: string | null,
    after: string | null,
  ): Promise<void> {
    const rows = await this.deps.listHeads();
    const page = snapshotPage(rows, (row) => row.id, after, this.deps.pageSize ?? SNAPSHOT_PAGE);
    // Watch only once the client holds the whole snapshot; until then it pulls pages.
    this.watchCursor = page.next === null ? cursor : null;
    this.deps.emit({
      type: "sync.heads",
      payload: {
        requestId,
        kind: "snapshot",
        ...(reason ? { reason } : {}),
        cursor,
        heads: page.items,
        removed: [],
        next: page.next,
      },
    });
    if (page.next === null) this.scheduleFlush();
  }

  private scheduleFlush(): void {
    if (this.watchCursor === null || this.flushTimer) return;
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null;
      this.flushing = this.flushing.then(() => this.flush()).catch(this.deps.onError);
    }, this.deps.coalesceMs ?? WATCH_COALESCE_MS);
    this.flushTimer.unref?.();
  }

  private async flush(): Promise<void> {
    const from = this.watchCursor;
    if (from === null) return;
    const answer = this.deps.heads.log.since(from);
    if (answer.kind === "snapshot") {
      await this.sendSnapshotPage(answer.cursor, answer.reason, null, null);
      return;
    }
    if (answer.changed.length === 0 && answer.removed.length === 0) return;
    await this.sendDelta(answer.cursor, answer.changed, answer.removed, null);
  }
}
