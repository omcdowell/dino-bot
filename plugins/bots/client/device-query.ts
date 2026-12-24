/**
 * State the plugin keeps on the device and nowhere else (the thread cache, "seen up to" times, the
 * avatar outbox, last known statuses): written with `setQueryData`, kept by the app's plugin cache.
 *
 * It has no query function. The app invalidates every query of a plugin once the host's live
 * catalog confirms it, and a query function that answers with the value held puts that value back
 * over one written while it ran: a group's thread on screen was dropped from the device copy
 * (group-offline, 2026-12-24).
 */
import { skipToken, type QueryKey } from "@tanstack/react-query";

export function deviceQueryOptions<T>(queryKey: QueryKey, empty: T) {
  return {
    queryKey,
    queryFn: skipToken as typeof skipToken,
    // Older than any stored copy, so one restored later takes over.
    initialData: empty,
    initialDataUpdatedAt: 0,
    staleTime: Infinity,
    gcTime: Infinity,
    meta: { persist: true },
  };
}
