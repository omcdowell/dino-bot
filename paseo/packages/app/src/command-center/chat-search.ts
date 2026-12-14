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
/** How long a search waits for a dropped host to reconnect before it reports the failure. */
const CHAT_SEARCH_RECONNECT_MS = 60_000;

interface ChatSearchHost {
  serverId: string;
  serverLabel: string;
  client: DaemonClient;
}

interface ChatSearchState {
  requestKey: string | null;
  hits: readonly HostChatHit[];
  loading: boolean;
  /** Why a host's search could not finish; its chats are missing from `hits`. */
  error: string | null;
}

const EMPTY: ChatSearchState = { requestKey: null, hits: [], loading: false, error: null };

/**
 * True once the client is connected (at once if it is), false if it is disposed, the wait times out
 * or the search is dropped. The client reconnects by itself; this only waits for it.
 */
export function waitForConnection(
  client: Pick<DaemonClient, "subscribeConnectionStatus">,
  signal: AbortSignal,
  timeoutMs: number = CHAT_SEARCH_RECONNECT_MS,
): Promise<boolean> {
  if (signal.aborted) return Promise.resolve(false);
  return new Promise((resolve) => {
    const cleanups: Array<() => void> = [];
    // Each way out runs the cleanups once; the first answer is the promise's (later ones are no-ops).
    const finish = (connected: boolean) => {
      for (const cleanup of cleanups.splice(0)) cleanup();
      resolve(connected);
    };
    const onAbort = () => finish(false);
    const timer = setTimeout(onAbort, timeoutMs);
    cleanups.push(() => clearTimeout(timer));
    signal.addEventListener("abort", onAbort);
    cleanups.push(() => signal.removeEventListener("abort", onAbort));
    const unsubscribe = client.subscribeConnectionStatus((state) => {
      if (state.status === "connected" || state.status === "disposed") {
        queueMicrotask(() => finish(state.status === "connected"));
      }
    });
    cleanups.push(unsubscribe);
  });
}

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
}): { hits: readonly HostChatHit[]; loading: boolean; error: string | null } {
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
    const dropped = new AbortController();
    setState((previous) => ({ requestKey, hits: previous.hits, loading: true, error: null }));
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
              // A dropped connection rejects the page in flight: ask again once it is back.
              recover: () => waitForConnection(host.client, dropped.signal),
            });
            return hits && { serverId: host.serverId, serverLabel: host.serverLabel, hits };
          } catch (error) {
            // One host failing leaves the others' chats, and says so rather than "No matches".
            return {
              serverId: host.serverId,
              serverLabel: host.serverLabel,
              hits: [],
              error: `${host.serverLabel}: ${error instanceof Error ? error.message : String(error)}`,
            };
          }
        }),
      );
      if (stale || perHost.some((entry) => entry === null)) return;
      const entries = perHost.filter((entry) => entry !== null);
      setState({
        requestKey,
        hits: mergeHostChatHits(entries),
        loading: false,
        error:
          entries.flatMap((entry) => ("error" in entry && entry.error ? [entry.error] : [])).join("; ") ||
          null,
      });
    }
    const timer = setTimeout(() => void search(), CHAT_SEARCH_DEBOUNCE_MS);
    return () => {
      stale = true;
      dropped.abort();
      clearTimeout(timer);
    };
  }, [hosts, query, requestKey]);

  return {
    hits: requestKey ? state.hits : [],
    loading: Boolean(requestKey) && (state.requestKey !== requestKey || state.loading),
    error: requestKey && state.requestKey === requestKey ? state.error : null,
  };
}
