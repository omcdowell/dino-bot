import { useEffect, useMemo, useState } from "react";
import { useShallow } from "zustand/shallow";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { hostSupportsFeature } from "@/runtime/host-features";
import { useHosts } from "@/runtime/host-runtime";
import { useSessionStore } from "@/stores/session-store";
import {
  BOT_LABEL,
  collectChatHits,
  mergeHostChatHits,
  type HostChatHit,
} from "./chat-search-model";

const CHAT_SEARCH_DEBOUNCE_MS = 200;

interface ChatSearchHost {
  serverId: string;
  serverLabel: string;
  client: DaemonClient;
}

interface ChatSearchState {
  requestKey: string | null;
  hits: readonly HostChatHit[];
  loading: boolean;
}

const EMPTY: ChatSearchState = { requestKey: null, hits: [], loading: false };

/** Connected hosts whose daemon answers `agent.search` (`server_info.features.chatSearch`). */
export function useChatSearchHosts(): readonly ChatSearchHost[] {
  const hosts = useHosts();
  const entries = useSessionStore(
    useShallow((state) =>
      hosts.map((host) => {
        const session = state.sessions[host.serverId];
        return session?.client && hostSupportsFeature(session.serverInfo, "chatSearch")
          ? session.client
          : null;
      }),
    ),
  );
  return useMemo(
    () =>
      hosts.flatMap((host, index) => {
        const client = entries[index];
        return client ? [{ serverId: host.serverId, serverLabel: host.label, client }] : [];
      }),
    [entries, hosts],
  );
}

/**
 * Debounced chat search over every host that supports it. Typing again drops the older search:
 * the app ignores its answer and the daemon stops it (a newer `agent.search` on the connection
 * cancels the running one). Hits of the previous query stay up until the new ones arrive.
 */
export function useChatSearch(input: {
  enabled: boolean;
  query: string;
  hosts: readonly ChatSearchHost[];
}): { hits: readonly HostChatHit[]; loading: boolean } {
  const [state, setState] = useState<ChatSearchState>(EMPTY);
  const query = input.query.trim();
  const hosts = input.hosts;
  const requestKey =
    input.enabled && query && hosts.length > 0
      ? `${hosts.map((host) => host.serverId).join("\0")}\0${query}`
      : null;

  useEffect(() => {
    if (!requestKey) {
      setState(EMPTY);
      return;
    }
    let stale = false;
    setState((previous) => ({ requestKey, hits: previous.hits, loading: true }));
    async function search(): Promise<void> {
      const perHost = await Promise.all(
        hosts.map(async (host) => {
          try {
            const hits = await collectChatHits({
              isStale: () => stale,
              search: ({ cursor }) =>
                host.client.searchChats({
                  query,
                  nameLabel: BOT_LABEL,
                  includeArchived: true,
                  cursor,
                }),
            });
            return hits && { serverId: host.serverId, serverLabel: host.serverLabel, hits };
          } catch {
            // One host failing (disconnected mid-search) leaves the others' chats.
            return { serverId: host.serverId, serverLabel: host.serverLabel, hits: [] };
          }
        }),
      );
      if (stale || perHost.some((entry) => entry === null)) return;
      setState({
        requestKey,
        hits: mergeHostChatHits(perHost.filter((entry) => entry !== null)),
        loading: false,
      });
    }
    const timer = setTimeout(() => void search(), CHAT_SEARCH_DEBOUNCE_MS);
    return () => {
      stale = true;
      clearTimeout(timer);
    };
  }, [hosts, query, requestKey]);

  return {
    hits: requestKey ? state.hits : [],
    loading: Boolean(requestKey) && (state.requestKey !== requestKey || state.loading),
  };
}
