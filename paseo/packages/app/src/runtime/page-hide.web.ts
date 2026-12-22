/**
 * Calls `listener` when the page unloads or goes into the back/forward cache (web `pagehide`).
 * It runs synchronously while the page can still write to localStorage; IndexedDB writes started
 * now are dropped (runtime/replica-cache/unload-journal.ts). Native has no page: see
 * page-hide.native.ts.
 */
export function onPageHide(listener: () => void): () => void {
  if (typeof window === "undefined" || typeof window.addEventListener !== "function") {
    return () => undefined;
  }
  window.addEventListener("pagehide", listener);
  return () => window.removeEventListener("pagehide", listener);
}
