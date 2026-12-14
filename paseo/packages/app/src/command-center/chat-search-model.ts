import type { ChatSearchHit, ChatSearchPayload } from "@getpaseo/client/internal/daemon-client";
import { joinSubtitleParts, type CommandCenterChatResult } from "./results";

/**
 * The Command Center's Chats section. A bot chat is an agent labelled `bot=<bot id>`; the daemon
 * searches them by bot name, title and message text, archived ones included (`agent.search`).
 * Nothing here loads a chat's history into the app.
 */

export const BOT_LABEL = "bot";
/** Rows wanted per query; paging stops once this many hits are in, or the chats run out. */
export const CHAT_SEARCH_WANTED = 20;
/** Pages per host per query at most: each page reads a bounded number of histories. */
const CHAT_SEARCH_MAX_PAGES = 10;
/** Tries per search at a page that fails (a dropped connection loses the reply in flight). */
const CHAT_SEARCH_PAGE_ATTEMPTS = 3;

export interface HostChatHit extends ChatSearchHit {
  serverId: string;
  serverLabel: string;
}

/** "the-fat-controller" → "The Fat Controller", as bots are named in their `.bot.json`. */
export function botDisplayName(botId: string): string {
  return botId
    .split(/[-_.\s]+/)
    .filter(Boolean)
    .map((word) => word[0]!.toUpperCase() + word.slice(1))
    .join(" ");
}

function recency(value: string | null): number {
  const time = value ? Date.parse(value) : Number.NaN;
  return Number.isNaN(time) ? 0 : time;
}

const MATCH_RANK: Record<ChatSearchHit["match"], number> = { name: 0, title: 1, message: 2 };

/** The daemon's order, across hosts: active before archived, then name, title, message, then newest. */
export function compareChatHits(left: ChatSearchHit, right: ChatSearchHit): number {
  if (left.archived !== right.archived) return left.archived ? 1 : -1;
  const matchDelta = MATCH_RANK[left.match] - MATCH_RANK[right.match];
  if (matchDelta !== 0) return matchDelta;
  return recency(right.lastActivityAt) - recency(left.lastActivityAt);
}

/**
 * Page through one host's chats until `wanted` hits are in or the chats run out. Null when the
 * search was superseded (by a newer one on the same host, or by `isStale`): the caller keeps
 * what it showed before.
 *
 * A page that fails (the connection dropped, so its reply never came) is asked again from the same
 * cursor once `recover` says the host is back, keeping the pages already in. A search that still
 * cannot finish rejects, so the caller can say so instead of showing "No matches".
 */
export async function collectChatHits(input: {
  search(page: { cursor?: number }): Promise<ChatSearchPayload>;
  isStale(): boolean;
  /** After a failed page: true once asking again can work (the host is connected), false to give up. */
  recover?(error: unknown): Promise<boolean>;
  wanted?: number;
}): Promise<ChatSearchHit[] | null> {
  const wanted = input.wanted ?? CHAT_SEARCH_WANTED;
  const hits: ChatSearchHit[] = [];
  let cursor: number | undefined;
  let failures = 0;
  for (let page = 0; page < CHAT_SEARCH_MAX_PAGES; ) {
    let payload: ChatSearchPayload;
    try {
      payload = await input.search({ cursor });
    } catch (error) {
      if (input.isStale()) return null;
      failures += 1;
      if (failures >= CHAT_SEARCH_PAGE_ATTEMPTS || !input.recover) throw error;
      const again = await input.recover(error);
      if (input.isStale()) return null;
      if (!again) throw error;
      continue;
    }
    if (payload.cancelled || input.isStale()) return null;
    hits.push(...payload.hits);
    page += 1;
    if (payload.nextCursor === null || hits.length >= wanted) break;
    cursor = payload.nextCursor;
  }
  return hits.sort(compareChatHits).slice(0, wanted);
}

export function mergeHostChatHits(
  hosts: readonly { serverId: string; serverLabel: string; hits: readonly ChatSearchHit[] }[],
): HostChatHit[] {
  return hosts
    .flatMap((host) =>
      host.hits.map((hit) => ({ ...hit, serverId: host.serverId, serverLabel: host.serverLabel })),
    )
    .sort(compareChatHits);
}

export interface ChatResultLabels {
  archived: string;
  untitled: string;
  timeAgo(at: Date): string;
}

/** Rows for the Chats section. `open` is the app's normal agent navigation, archived or not. */
export function buildChatResults(input: {
  hits: readonly HostChatHit[];
  showHost: boolean;
  labels: ChatResultLabels;
  open(target: { serverId: string; agentId: string; workspaceId: string | null }): void;
}): CommandCenterChatResult[] {
  return input.hits.map((hit) => {
    const botName = hit.name ? botDisplayName(hit.name) : null;
    const at = hit.lastActivityAt ? new Date(hit.lastActivityAt) : null;
    return {
      kind: "chat",
      id: `chat:${hit.serverId}:${hit.agentId}`,
      serverId: hit.serverId,
      agentId: hit.agentId,
      title: hit.title || botName || input.labels.untitled,
      subtitle: joinSubtitleParts([
        input.showHost ? hit.serverLabel : null,
        hit.title ? botName : null,
        hit.snippet ?? (at ? input.labels.timeAgo(at) : null),
      ]),
      archived: hit.archived,
      archivedLabel: hit.archived ? input.labels.archived : null,
      run: () =>
        input.open({
          serverId: hit.serverId,
          agentId: hit.agentId,
          workspaceId: hit.workspaceId ?? null,
        }),
    };
  });
}

export interface BotChatAgent {
  serverId: string;
  serverLabel: string;
  id: string;
  title: string | null;
  labels: Record<string, string>;
  lastActivityAt: Date;
  workspaceId?: string | null;
}

export function isBotChat(agent: { labels: Record<string, string> }): boolean {
  return BOT_LABEL in agent.labels;
}

/**
 * The Chats section before anything is typed: the most recent bot chats the app already lists.
 * The section replaces bot chats in Agents, so they stay one tap away with an empty query too.
 */
export function recentBotChatHits(
  agents: readonly BotChatAgent[],
  supportsChatSearch: (serverId: string) => boolean,
  limit: number,
): HostChatHit[] {
  return agents
    .filter((agent) => isBotChat(agent) && supportsChatSearch(agent.serverId))
    .sort((left, right) => right.lastActivityAt.getTime() - left.lastActivityAt.getTime())
    .slice(0, limit)
    .map((agent) => ({
      serverId: agent.serverId,
      serverLabel: agent.serverLabel,
      agentId: agent.id,
      title: agent.title,
      name: agent.labels[BOT_LABEL] ?? null,
      archived: false,
      lastActivityAt: agent.lastActivityAt.toISOString(),
      workspaceId: agent.workspaceId ?? null,
      match: "name",
      snippet: null,
    }));
}

/**
 * Workspace rows that only duplicate Chats: a bot's folder, where every agent the app lists is
 * one of that bot's chats. A workspace with any other agent, or none, keeps its row. Keys are
 * `serverId:workspaceId`, like the workspace row ids.
 */
export function botChatWorkspaceKeys(
  agents: readonly BotChatAgent[],
  supportsChatSearch: (serverId: string) => boolean,
): Set<string> {
  const onlyBotChats = new Map<string, boolean>();
  for (const agent of agents) {
    if (!agent.workspaceId || !supportsChatSearch(agent.serverId)) continue;
    const key = `${agent.serverId}:${agent.workspaceId}`;
    onlyBotChats.set(key, (onlyBotChats.get(key) ?? true) && isBotChat(agent));
  }
  return new Set([...onlyBotChats].filter(([, only]) => only).map(([key]) => key));
}
