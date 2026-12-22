import type { UnloadJournal } from "./unload-journal";

/**
 * Native has no unload journal: SQLite writes are not dropped by a page unload. A phone killed in
 * the background is covered by the first-copy rule and the flush when the app is hidden.
 */
export function createDeviceUnloadJournal(): UnloadJournal | null {
  return null;
}
