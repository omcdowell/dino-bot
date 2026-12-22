/**
 * Unload journal (web only; offline-save, 2026-12-20).
 *
 * Chromium drops IndexedDB writes still running when a page unloads, and a write takes 50–450 ms
 * from commit to stored. A chat opened just before a reload or a closed tab was lost however soon
 * the write was scheduled. At `pagehide` the replica cache writes its pending and in-flight row
 * changes here instead: localStorage is synchronous, so they survive the unload. The next start
 * applies them to IndexedDB before its first read and removes the key.
 *
 * - One key, versioned inside. A journal of another version, or one that does not parse, is
 *   removed and ignored.
 * - Replay never overwrites newer data: a row the store wrote or touched at or after `writtenAt`
 *   (the in-flight write landed after all, or another window saved it since) is left alone, so
 *   replaying twice is the same as replaying once.
 * - Size: at most `maxChars` (about 1 MB of localStorage). Over it, or on a quota error, the most
 *   recently changed groups that fit are kept and one line is logged. A group (a chat head with its
 *   pages and cursor) is kept whole or not at all, and a group marked `onlyIfComplete` (directory
 *   checkpoint, heads cursor, a baseline's deletes) only when nothing was left out: a partial
 *   journal leaves IndexedDB with older rows and their older cursor, never a cursor ahead of rows.
 * - Writing never throws: it runs while the page unloads.
 */
import { z } from "zod";
import type { ReplicaRow, ReplicaRowChanges, ReplicaRowKey, ReplicaRowStore } from "./row-store";
import { REPLICA_ROW_KINDS } from "./row-store-schema";

export const UNLOAD_JOURNAL_KEY = "@paseo:replica-unload-journal";
export const UNLOAD_JOURNAL_VERSION = 1;
/** localStorage keeps UTF-16: 512 K characters is about 1 MB of its ~5 MB quota. */
export const UNLOAD_JOURNAL_MAX_CHARS = 512 * 1024;

export interface UnloadJournalStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

/** Row changes that must reach the store together (a chat head with its pages and cursor). */
export interface UnloadJournalGroup {
  upserts: ReplicaRow[];
  deletes: ReplicaRowKey[];
  /** Kept only when the whole journal fits (cursors and checkpoints, a baseline's deletes). */
  onlyIfComplete?: boolean;
}

export interface TakenUnloadJournal {
  raw: string;
  writtenAt: number;
  changes: ReplicaRowChanges;
}

export interface UnloadJournal {
  /** Groups oldest first. Never throws. */
  write(groups: readonly UnloadJournalGroup[], writtenAt: number): void;
  /** The stored journal, or null (none, unknown version, unreadable: removed). Never throws. */
  take(): TakenUnloadJournal | null;
  /** Removes the journal `take` returned, unless a newer one replaced it since. */
  remove(taken: TakenUnloadJournal): void;
}

const RowKeySchema = z.strictObject({
  serverId: z.string(),
  kind: z.enum(REPLICA_ROW_KINDS),
  id: z.string(),
});
const RowSchema = RowKeySchema.extend({ payload: z.string() });
const JournalSchema = z.strictObject({
  v: z.literal(UNLOAD_JOURNAL_VERSION),
  writtenAt: z.number(),
  upserts: z.array(RowSchema),
  deletes: z.array(RowKeySchema),
});
const VersionSchema = z.object({ v: z.unknown() });

function keyOf(key: ReplicaRowKey): string {
  return `${key.serverId}\u0000${key.kind}\u0000${key.id}`;
}

/** The groups flattened in order: a later change to a row replaces an earlier one. */
function flatten(groups: readonly UnloadJournalGroup[]): ReplicaRowChanges {
  const last = new Map<string, { upsert: ReplicaRow } | { delete: ReplicaRowKey }>();
  for (const group of groups) {
    for (const key of group.deletes) {
      const id = keyOf(key);
      last.delete(id);
      last.set(id, { delete: { serverId: key.serverId, kind: key.kind, id: key.id } });
    }
    for (const row of group.upserts) {
      const id = keyOf(row);
      last.delete(id);
      last.set(id, { upsert: row });
    }
  }
  const changes: ReplicaRowChanges = { upserts: [], deletes: [] };
  for (const change of last.values()) {
    if ("upsert" in change) changes.upserts.push(change.upsert);
    else changes.deletes.push(change.delete);
  }
  return changes;
}

function serialize(groups: readonly UnloadJournalGroup[], writtenAt: number): string {
  return JSON.stringify({ v: UNLOAD_JOURNAL_VERSION, writtenAt, ...flatten(groups) });
}

/** The newest groups whose rows fit in `maxChars`, in their original order. */
function newestThatFit(
  groups: readonly UnloadJournalGroup[],
  maxChars: number,
): UnloadJournalGroup[] {
  const kept: UnloadJournalGroup[] = [];
  let size = 64;
  for (let index = groups.length - 1; index >= 0; index -= 1) {
    const group = groups[index]!;
    if (group.onlyIfComplete) continue;
    const groupSize = JSON.stringify(group.upserts).length + JSON.stringify(group.deletes).length;
    if (size + groupSize > maxChars) continue;
    size += groupSize;
    kept.unshift(group);
  }
  return kept;
}

export function createUnloadJournal(
  storage: UnloadJournalStorage,
  options: { maxChars?: number; log?: (line: string) => void } = {},
): UnloadJournal {
  const maxChars = options.maxChars ?? UNLOAD_JOURNAL_MAX_CHARS;
  const log = options.log ?? ((line: string) => console.warn(line));

  const tryStore = (json: string): boolean => {
    try {
      storage.setItem(UNLOAD_JOURNAL_KEY, json);
      return true;
    } catch {
      return false;
    }
  };

  return {
    write(groups, writtenAt) {
      try {
        if (groups.every((group) => group.upserts.length === 0 && group.deletes.length === 0)) {
          return;
        }
        const whole = serialize(groups, writtenAt);
        if (whole.length <= maxChars && tryStore(whole)) return;
        // Over the cap or over the quota: the newest groups that fit, fewer until one is stored.
        let kept = newestThatFit(groups, maxChars);
        while (kept.length > 0 && !tryStore(serialize(kept, writtenAt))) {
          kept = kept.slice(Math.ceil(kept.length / 2));
        }
        if (kept.length === 0) storage.removeItem(UNLOAD_JOURNAL_KEY);
        log(
          `[replica-cache] unload journal over ${maxChars} characters or the storage quota: kept the newest ${kept.length} of ${groups.length} changes`,
        );
      } catch {
        // Unloading: nothing to report to, and the batched IndexedDB write may still land.
      }
    },

    take() {
      let raw: string | null;
      try {
        raw = storage.getItem(UNLOAD_JOURNAL_KEY);
      } catch {
        return null;
      }
      if (raw === null) return null;
      try {
        const value: unknown = JSON.parse(raw);
        const parsed = JournalSchema.safeParse(value);
        if (parsed.success) {
          const { writtenAt, upserts, deletes } = parsed.data;
          return { raw, writtenAt, changes: { upserts, deletes } };
        }
        const version = VersionSchema.safeParse(value);
        log(
          `[replica-cache] unload journal ignored: ${version.success && version.data.v !== UNLOAD_JOURNAL_VERSION ? `version ${String(version.data.v)}` : "unreadable"}`,
        );
      } catch {
        log("[replica-cache] unload journal ignored: unreadable");
      }
      try {
        storage.removeItem(UNLOAD_JOURNAL_KEY);
      } catch {
        // Left for the next start to ignore again.
      }
      return null;
    },

    remove(taken) {
      try {
        if (storage.getItem(UNLOAD_JOURNAL_KEY) === taken.raw) {
          storage.removeItem(UNLOAD_JOURNAL_KEY);
        }
      } catch {
        // The next start replays it again, which changes nothing (see replayUnloadJournal).
      }
    },
  };
}

/**
 * Applies a journal to the store in one transaction, leaving every row the store wrote or touched
 * at or after the journal was written (it holds the same or newer data).
 */
export async function replayUnloadJournal(
  store: ReplicaRowStore,
  journal: Pick<TakenUnloadJournal, "writtenAt" | "changes">,
): Promise<void> {
  const { upserts, deletes } = journal.changes;
  if (upserts.length === 0 && deletes.length === 0) return;
  const newer = new Set(
    (await store.readIndex())
      .filter((entry) => entry.touchedAt >= journal.writtenAt)
      .map((entry) => keyOf(entry)),
  );
  const changes: ReplicaRowChanges = {
    upserts: upserts.filter((row) => !newer.has(keyOf(row))),
    deletes: deletes.filter((key) => !newer.has(keyOf(key))),
  };
  if (changes.upserts.length === 0 && changes.deletes.length === 0) return;
  await store.apply(changes);
}

/** The browser's localStorage, or null where there is none (native, node tests). */
export function createBrowserUnloadJournal(): UnloadJournal | null {
  try {
    if (typeof globalThis.localStorage === "undefined" || globalThis.localStorage === null) {
      return null;
    }
    return createUnloadJournal(globalThis.localStorage);
  } catch {
    return null;
  }
}
