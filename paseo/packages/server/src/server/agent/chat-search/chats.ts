import { setImmediate } from "node:timers/promises";
import { messageBlocks, renderedMayMatch, searchPattern } from "./index.js";

/**
 * Search across chats (the Command Center's Chats section): by title, by the chat's name label
 * (a bot chat's `bot=<id>`), and by message text, archived chats included when asked.
 *
 * Paging is by chat, not by hit: `cursor` is the index of the next chat to look at in the
 * candidates' search order (active before archived, newest first), so a page never repeats a chat
 * and a resumed search never skips one. A page ends after `limit` hits or after `readBudget`
 * history reads, whichever is first, so one request stays short even when most chats miss.
 * Ranking inside a page is `compareChatHits`; the client merges pages with the same order.
 */

export interface SearchableMessage {
  role: "user" | "assistant";
  text: string;
}

export interface ChatSearchCandidate {
  id: string;
  title: string | null;
  labels: Record<string, string>;
  archivedAt: string | null;
  lastActivityAt: string | null;
  workspaceId?: string | null;
  /**
   * Chats with the same key show one history (a plugin bot's chats all replay the bot's one log). Its
   * text is searched once, for the first of them in search order; the others are found by name or title.
   */
  historyKey?: string | null;
}

/**
 * The history a chat replays, for `historyKey`: where its messages are read from. A pi chat's
 * history is its session file (`nativeHandle`); the session id alone does not name it, and two
 * chats sharing an id would leave one chat's file unsearched. Without a file, the persisted
 * session. The provider is left out on purpose: a plugin bot's chats on different engines (Claude
 * Code, Antigravity) persist the same session, the bot, and replay the same log, so a hit in it
 * belongs to one chat, not one per engine.
 */
export function chatHistoryKey(
  persistence:
    | {
        provider: string;
        sessionId: string;
        nativeHandle?: unknown;
        metadata?: Record<string, unknown>;
      }
    | null
    | undefined,
): string | null {
  if (!persistence) return null;
  // A bot's pi chat has a session file too, but shows the bot's log, like the bot's chats on other engines.
  const log = persistence.metadata?.pluginProviderPersistence;
  if (log !== undefined) return `plugin:${JSON.stringify(log)}`;
  if (typeof persistence.nativeHandle === "string" && persistence.nativeHandle)
    return `file:${persistence.nativeHandle}`;
  return persistence.sessionId || null;
}

export type ChatSearchMatch = "name" | "title" | "message";

export interface ChatSearchHit {
  agentId: string;
  title: string | null;
  /** The chat's name label value (a bot id), when the chat has one. */
  name: string | null;
  archived: boolean;
  lastActivityAt: string | null;
  /** The workspace the chat opens in, so the app can open it without looking it up. */
  workspaceId: string | null;
  match: ChatSearchMatch;
  /** For message hits: the first matching line, whitespace collapsed, cut around the match. */
  snippet: string | null;
}

export interface ChatSearchResult {
  hits: ChatSearchHit[];
  nextCursor: number | null;
}

export interface SearchChatsInput {
  candidates: readonly ChatSearchCandidate[];
  query: string;
  /** Only chats carrying this label are searched; its value is matched as the chat's name. */
  nameLabel: string;
  includeArchived: boolean;
  cursor?: number;
  limit?: number;
  readBudget?: number;
  signal?: AbortSignal;
  /** The chat's messages, oldest first, or null when its history cannot be read without starting it. */
  readMessages(candidate: ChatSearchCandidate): Promise<readonly SearchableMessage[] | null>;
}

const DEFAULT_LIMIT = 20;
const DEFAULT_READ_BUDGET = 12;
const SNIPPET_CONTEXT = 48;
const MATCH_RANK: Record<ChatSearchMatch, number> = { name: 0, title: 1, message: 2 };

export class ChatSearchCancelledError extends Error {
  constructor() {
    super("Chat search cancelled");
    this.name = "ChatSearchCancelledError";
  }
}

function recency(value: string | null): number {
  const time = value ? Date.parse(value) : Number.NaN;
  return Number.isNaN(time) ? 0 : time;
}

/** Active before archived; then name, title, message; then newest first. */
export function compareChatHits(left: ChatSearchHit, right: ChatSearchHit): number {
  if (left.archived !== right.archived) return left.archived ? 1 : -1;
  const matchDelta = MATCH_RANK[left.match] - MATCH_RANK[right.match];
  if (matchDelta !== 0) return matchDelta;
  return recency(right.lastActivityAt) - recency(left.lastActivityAt);
}

function searchOrder(left: ChatSearchCandidate, right: ChatSearchCandidate): number {
  const leftArchived = left.archivedAt ? 1 : 0;
  const rightArchived = right.archivedAt ? 1 : 0;
  if (leftArchived !== rightArchived) return leftArchived - rightArchived;
  const delta = recency(right.lastActivityAt) - recency(left.lastActivityAt);
  return delta || left.id.localeCompare(right.id);
}

function matches(text: string | null | undefined, pattern: RegExp): boolean {
  if (!text) return false;
  pattern.lastIndex = 0;
  return pattern.test(text);
}

/** `the-fat-controller` is also found as "fat controller". */
function nameMatches(name: string, pattern: RegExp): boolean {
  return matches(name, pattern) || matches(name.replace(/[-_.]+/g, " "), pattern);
}

function snippetOf(messages: readonly SearchableMessage[], pattern: RegExp): string | null {
  for (const message of messages) {
    if (message.role === "assistant" && !renderedMayMatch(message.text.replace(/\r/g, ""), pattern))
      continue;
    for (const block of messageBlocks(message.role, message.text)) {
      const line = block.replace(/\s+/g, " ").trim();
      pattern.lastIndex = 0;
      const found = pattern.exec(line);
      if (!found) continue;
      const start = Math.max(0, found.index - SNIPPET_CONTEXT);
      const end = Math.min(line.length, found.index + found[0].length + SNIPPET_CONTEXT);
      return `${start > 0 ? "…" : ""}${line.slice(start, end)}${end < line.length ? "…" : ""}`;
    }
  }
  return null;
}

function throwIfCancelled(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw new ChatSearchCancelledError();
}

export async function searchChats(input: SearchChatsInput): Promise<ChatSearchResult> {
  const hits: ChatSearchHit[] = [];
  if (!input.query.trim()) return { hits, nextCursor: null };
  const pattern = searchPattern(input.query);
  const limit = input.limit ?? DEFAULT_LIMIT;
  const readBudget = input.readBudget ?? DEFAULT_READ_BUDGET;
  const ordered = input.candidates
    .filter((candidate) => input.nameLabel in candidate.labels)
    .filter((candidate) => input.includeArchived || !candidate.archivedAt)
    .sort(searchOrder);

  // Where each shared history is searched: the first chat carrying it. Stateless, so pages agree.
  const historyOwner = new Map<string, number>();
  ordered.forEach((candidate, at) => {
    if (candidate.historyKey && !historyOwner.has(candidate.historyKey))
      historyOwner.set(candidate.historyKey, at);
  });

  let reads = 0;
  let index = input.cursor ?? 0;
  for (; index < ordered.length; index += 1) {
    if (hits.length >= limit || reads >= readBudget) break;
    throwIfCancelled(input.signal);
    const candidate = ordered[index]!;
    const name = candidate.labels[input.nameLabel] ?? null;
    const base = {
      agentId: candidate.id,
      title: candidate.title,
      name,
      archived: Boolean(candidate.archivedAt),
      lastActivityAt: candidate.lastActivityAt,
      workspaceId: candidate.workspaceId ?? null,
    };
    if (name && nameMatches(name, pattern)) {
      hits.push({ ...base, match: "name", snippet: null });
      continue;
    }
    if (matches(candidate.title, pattern)) {
      hits.push({ ...base, match: "title", snippet: null });
      continue;
    }
    if (candidate.historyKey && historyOwner.get(candidate.historyKey) !== index) continue;
    reads += 1;
    let messages: readonly SearchableMessage[] | null;
    try {
      messages = await input.readMessages(candidate);
    } catch (error) {
      // A read stopped by a newer search is that search's cancellation, not a failure.
      throwIfCancelled(input.signal);
      throw error;
    }
    throwIfCancelled(input.signal);
    const snippet = messages ? snippetOf(messages, pattern) : null;
    if (snippet !== null) hits.push({ ...base, match: "message", snippet });
    // Large histories: let other daemon work in between chats.
    await setImmediate();
  }
  hits.sort(compareChatHits);
  return { hits, nextCursor: index < ordered.length ? index : null };
}
