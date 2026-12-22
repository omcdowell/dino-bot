import { useEffect, useMemo, useSyncExternalStore } from "react";
import { useNetworkStatus } from "@/hooks/use-network-status";
import {
  findConnectionFault,
  findHostOutage,
  type ConnectionFault,
} from "@/screens/network-status/model";
import { useOutboxStore, type OutboxRecord } from "@/stores/outbox-store";

/** A fault must hold this long before the banner shows, so a quick reconnect stays silent. */
export const CONNECTION_FAULT_DEBOUNCE_MS = 2000;

export interface ConnectionFaultView extends ConnectionFault {
  /** Messages for this host not yet with the daemon (clock, or failed). */
  waiting: number;
}

export function countWaitingMessages(
  records: readonly OutboxRecord[],
  serverId: string | null,
): number {
  return records.filter(
    (record) =>
      (serverId === null || record.serverId === serverId) &&
      (record.state === "outbox" || record.state === "failed" || record.state === "unknown"),
  ).length;
}

// Which hosts' faults have held past the debounce: one state for the whole app, so every panel
// on a host shows the same thing. A chat opened mid-outage shows the banner at once, not the
// reconnecting toast for another debounce (OB1).
const shownHosts = new Set<string>();
const shownListeners = new Set<() => void>();

function setHostShown(key: string, shown: boolean): void {
  if (shownHosts.has(key) === shown) return;
  if (shown) shownHosts.add(key);
  else shownHosts.delete(key);
  for (const listener of shownListeners) listener();
}

function subscribeShown(listener: () => void): () => void {
  shownListeners.add(listener);
  return () => {
    shownListeners.delete(listener);
  };
}

/** Tests only: forget which hosts' faults were shown. */
export function resetConnectionFaultsShown(): void {
  shownHosts.clear();
}

export function useConnectionFault(serverId: string | null): ConnectionFaultView | null {
  const status = useNetworkStatus();
  const records = useOutboxStore((state) => state.records);
  const key = serverId ?? "";
  // Set once a fault has held for the debounce; cleared when there is none. While it is set, the
  // host's outage is held until the host is online again (findHostOutage): each reconnect attempt
  // starts as "checking", not a fault, so without it the banner went off and on between attempts,
  // and the screen during a cut link depended on where in the retry loop it was drawn (OB1).
  const shown = useSyncExternalStore(
    subscribeShown,
    () => shownHosts.has(key),
    () => shownHosts.has(key),
  );
  const fault = useMemo(
    () =>
      findConnectionFault(status, serverId) ?? (shown ? findHostOutage(status, serverId) : null),
    [serverId, shown, status],
  );
  const active = fault !== null;
  useEffect(() => {
    if (!active) {
      setHostShown(key, false);
      return undefined;
    }
    if (shownHosts.has(key)) return undefined;
    const timer = setTimeout(() => setHostShown(key, true), CONNECTION_FAULT_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [active, key]);
  return useMemo(() => {
    if (!fault || !shown) return null;
    return { ...fault, waiting: countWaitingMessages(records, serverId) };
  }, [fault, records, serverId, shown]);
}
