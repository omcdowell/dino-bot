/**
 * A chat's history before what it was opened with, read from its provider as it is asked for.
 *
 * A provider that keeps a long log (a plugin bot's) replays only the newest page when a chat opens, with each row's
 * `position` in the log; those positions are the rows' timeline seqs. Everything below the loaded timeline's first seq
 * is then in the log only: pages of it go straight to the app and are not kept here, so an open chat costs the same
 * however long its log is.
 *
 * The first loaded seq is the border. Loaded and live rows are always served from the timeline: a live row's seq
 * follows the last one and is not a log position. A new epoch (reload, rewind) starts over with positions from the log.
 */
import type {
  AgentPersistenceHandle,
  AgentTimelineItem,
  StoredChatMessage,
  StoredMessageSearch,
} from "./agent-sdk-types.js";
import { limitAgentTimelineItemContent } from "./agent-timeline-content.js";
import type {
  InMemoryAgentTimelineStore,
  TimelineBodyKeys,
  TimelineBodyLookup,
} from "./agent-timeline-store.js";
import type {
  AgentTimelineFetchOptions,
  AgentTimelineFetchResult,
} from "./agent-timeline-store-types.js";
import type { ProjectedTimelineRow } from "./timeline-projection.js";

export interface AgentHistoryPosition {
  start: number;
  end: number;
}

export interface AgentHistoryRow {
  item: AgentTimelineItem;
  timestamp?: string;
  position: AgentHistoryPosition;
}

/** Rows oldest first, and whether there are more on either side. */
export interface AgentHistoryPage {
  rows: AgentHistoryRow[];
  older: boolean;
  newer: boolean;
}

export type AgentHistorySelector =
  /** The newest `limit` rows that start before `before`; null is the newest page. */
  | { before: number | null; limit: number }
  /** The oldest `limit` rows that start after `after`; with `roles`, those messages only. */
  | { after: number; limit: number; roles?: Array<"user" | "assistant"> }
  /** The rows with these item ids (messageId or callId); unknown ones are left out. */
  | { ids: string[] };

/** What a session with more history than it replayed offers. */
export interface AgentHistorySource {
  hasOlderHistory?(): boolean;
  readHistoryPage?(select: AgentHistorySelector): Promise<AgentHistoryPage>;
}

/** Rows a request without a usable limit gets from the log. */
const DEFAULT_PAGE_ROWS = 200;
const ALL_ROWS = { limit: Number.MAX_SAFE_INTEGER };
/** Messages read at a time by a scan of the whole log. */
const SCAN_ROWS = 500;

export function toTimelineRow(row: AgentHistoryRow): ProjectedTimelineRow {
  const { start, end } = row.position;
  return {
    item: limitAgentTimelineItemContent(row.item),
    timestamp: row.timestamp ?? "",
    seq: end,
    seqStart: start,
    seqEnd: end,
    sourceSeqRanges: [{ startSeq: start, endSeq: end }],
    collapsed: [],
  };
}

/** One chat's timeline together with the log below it. */
export class AgentHistoryReader {
  constructor(
    private readonly store: InMemoryAgentTimelineStore,
    private readonly agentId: string,
    private readonly source: AgentHistorySource | null,
  ) {}

  /** The first seq the timeline holds when there is more below it, else null. */
  private border(): number | null {
    if (!this.source?.readHistoryPage || !this.source.hasOlderHistory?.()) return null;
    const { minSeq } = this.store.fetch(this.agentId, { direction: "tail", limit: 1 }).window;
    return minSeq > 1 ? minSeq : null;
  }

  private read(select: AgentHistorySelector): Promise<AgentHistoryPage> {
    return this.source!.readHistoryPage!(select);
  }

  /** The timeline's page, continued in the log where it runs out. */
  async fetch(options: AgentTimelineFetchOptions = {}): Promise<AgentTimelineFetchResult> {
    const loaded = this.store.fetch(this.agentId, options);
    const border = this.border();
    if (border === null || loaded.staleCursor) return loaded;
    const page =
      loaded.direction === "after"
        ? await this.fetchAfter(loaded, border, options)
        : await this.fetchBefore(loaded, border, options);
    // Rewound or reloaded while the log was read: its positions belong to the epoch before.
    return this.store.getEpoch(this.agentId) === loaded.epoch ? page : this.fetch(options);
  }

  private async fetchAfter(
    loaded: AgentTimelineFetchResult,
    border: number,
    options: AgentTimelineFetchOptions,
  ): Promise<AgentTimelineFetchResult> {
    const window = { ...loaded.window, minSeq: 1 };
    if (!loaded.gap) return { ...loaded, window, hasOlder: true };
    const after = options.cursor!.seq;
    const page = await this.read({ after, limit: Math.floor(options.limit || DEFAULT_PAGE_ROWS) });
    const rows = page.rows.filter((row) => row.position.start < border).map(toTimelineRow);
    // Up to the border; the next request goes on in the timeline.
    const complete = rows.length < page.rows.length || !page.newer;
    return {
      ...loaded,
      window,
      reset: false,
      gap: false,
      rows,
      startSeq: after + 1,
      endSeq: complete ? border - 1 : rows.at(-1)!.seqEnd,
      hasOlder: after > 0,
      hasNewer: true,
    };
  }

  private async fetchBefore(
    loaded: AgentTimelineFetchResult,
    border: number,
    options: AgentTimelineFetchOptions,
  ): Promise<AgentTimelineFetchResult> {
    const window = { ...loaded.window, minSeq: 1 };
    const limit = Math.floor(options.limit ?? DEFAULT_PAGE_ROWS);
    const missing = limit === 0 ? 0 : limit - loaded.rows.length;
    if (loaded.hasOlder || missing <= 0) return { ...loaded, window, hasOlder: true };
    const cursor = loaded.direction === "before" ? options.cursor?.seq : undefined;
    const before = Math.min(cursor ?? border, border);
    const page = await this.read({ before, limit: missing });
    const rows = page.rows.map(toTimelineRow);
    // A row recorded while the log was read has gone out live already: the newest page has it too.
    const now = loaded.direction === "tail" ? this.store.fetch(this.agentId, ALL_ROWS) : loaded;
    return {
      ...now,
      window: { ...now.window, minSeq: 1 },
      rows: [...rows, ...now.rows],
      startSeq: rows[0]?.seqStart ?? now.startSeq,
      endSeq: now.endSeq ?? before - 1,
      hasOlder: page.older,
      hasNewer: loaded.direction === "before" && (cursor ?? Infinity) <= loaded.window.maxSeq,
    };
  }

  /** Full rows by seq range and callId: the timeline's, else the log's. */
  async bodies(keys: TimelineBodyKeys): Promise<TimelineBodyLookup> {
    const border = this.border();
    if (border === null) return this.store.findRows(this.agentId, keys);
    const old = (keys.seqs ?? []).filter(([, to]) => to < border);
    const found = this.store.findRows(this.agentId, {
      seqs: (keys.seqs ?? []).filter(([, to]) => to >= border),
      callIds: keys.callIds,
    });
    const rows: ProjectedTimelineRow[] = [];
    const missing: (number | string)[] = [];
    for (const [from, to] of old) {
      const page = await this.read({
        after: from - 1,
        limit: Math.min(to - from + 1, DEFAULT_PAGE_ROWS),
      });
      const inRange = page.rows.filter((row) => row.position.start <= to);
      if (inRange.length === 0) missing.push(from);
      rows.push(...inRange.map(toTimelineRow));
    }
    const ids = found.missing.filter((key): key is string => typeof key === "string");
    if (ids.length > 0) {
      rows.push(
        ...(await this.read({ ids })).rows
          .filter((row) => row.position.start < border)
          .map(toTimelineRow),
      );
    }
    const calls = new Set(
      rows.flatMap(({ item }) => (item.type === "tool_call" ? [item.callId] : [])),
    );
    const seen = new Set<number>();
    return {
      rows: [...rows, ...found.rows].filter(
        (row) => !seen.has(row.seqStart) && seen.add(row.seqStart),
      ),
      missing: [
        ...missing,
        ...found.missing.filter((key) => typeof key !== "string" || !calls.has(key)),
      ],
    };
  }

  /** The whole history's messages after `after`, oldest first, a batch at a time; the loaded rows are the last batch. */
  async *messages(
    after = 0,
    roles?: Array<"user" | "assistant">,
  ): AsyncGenerator<ProjectedTimelineRow[]> {
    const border = this.border();
    let from = after;
    while (true) {
      if (border === null || from >= border - 1) break;
      const page = await this.read({
        after: from,
        limit: SCAN_ROWS,
        roles: roles ?? ["user", "assistant"],
      });
      const rows = page.rows.filter((row) => row.position.start < border);
      if (rows.length > 0) yield rows.map(toTimelineRow);
      if (rows.length < page.rows.length || !page.newer) break;
      from = rows.at(-1)!.position.start;
    }
    yield this.store.getRows(this.agentId);
  }

  /** The rows up to a message or seq (a fork's boundary): the loaded ones, or the log's page that ends there. */
  async rowsUpTo(at: { seq?: number; messageId?: string | null }): Promise<ProjectedTimelineRow[]> {
    const loaded = this.store.getRows(this.agentId);
    const border = this.border();
    if (border === null) return loaded;
    let { seq } = at;
    if (seq === undefined && at.messageId) {
      const { messageId } = at;
      const here = loaded.some(({ item }) => "messageId" in item && item.messageId === messageId);
      if (!here) seq = (await this.read({ ids: [messageId] })).rows[0]?.position.end;
    }
    if (seq === undefined || seq >= border) return loaded;
    return (await this.read({ before: seq + 1, limit: DEFAULT_PAGE_ROWS })).rows.map(toTimelineRow);
  }
}

/**
 * A bot's log for a chat whose own provider does not read it (pi). Any plugin provider with `session.history` or
 * `session.search` can: neither needs an engine, so they work with that provider switched off or its engine not
 * installed.
 */
export interface BotHistoryClient {
  readonly provider: string;
  readHistoryPage(
    handle: AgentPersistenceHandle,
    select: AgentHistorySelector,
  ): Promise<AgentHistoryPage | null>;
  searchStoredMessages(
    handle: AgentPersistenceHandle,
    input: StoredMessageSearch,
  ): Promise<StoredChatMessage[] | null>;
}

type HiddenRanges = ReadonlyArray<readonly [number, number]>;

let botHistoryClients: readonly BotHistoryClient[] = [];

/** The plugin providers registered now, switched off or not. */
export function setBotHistoryClients(clients: readonly BotHistoryClient[]): void {
  botHistoryClients = clients;
}

/** The first answer of a registered provider; null when none has one, and its error when all that could failed. */
async function askBotHistory<Answer>(
  bot: string,
  hidden: HiddenRanges,
  ask: (client: BotHistoryClient, handle: AgentPersistenceHandle) => Promise<Answer | null>,
  signal?: AbortSignal,
): Promise<Answer | null> {
  const persistence = { version: 1, data: hidden.length > 0 ? { bot, hidden } : { bot } };
  let failure: unknown;
  for (const client of botHistoryClients) {
    signal?.throwIfAborted();
    try {
      const answer = await ask(client, {
        provider: client.provider,
        sessionId: `plugin:${JSON.stringify(persistence)}`,
        metadata: { pluginProviderPersistence: persistence },
      });
      if (answer) return answer;
    } catch (error) {
      signal?.throwIfAborted();
      failure ??= error;
    }
  }
  if (failure) throw failure;
  return null;
}

/** A page of the bot's log; null when no registered provider can read it (the bots plugin is not loaded). */
export async function readBotHistoryPage(
  bot: string,
  select: AgentHistorySelector,
  hidden: HiddenRanges = [],
): Promise<AgentHistoryPage | null> {
  return await askBotHistory(bot, hidden, (client, handle) =>
    client.readHistoryPage(handle, select),
  );
}

/** The bot's messages with the query, from its whole log; null when no registered provider can search it. */
export async function searchBotHistory(
  bot: string,
  search: StoredMessageSearch,
  hidden: HiddenRanges = [],
): Promise<StoredChatMessage[] | null> {
  return await askBotHistory(
    bot,
    hidden,
    (client, handle) => client.searchStoredMessages(handle, search),
    search.signal,
  );
}
