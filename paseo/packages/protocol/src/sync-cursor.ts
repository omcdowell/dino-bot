/**
 * Sync cursors (R9, AR1 §3.2): list + watch from a cursor, the shape of the Kubernetes
 * resourceVersion and Replicache pull. A stream (one collection, or one chat) numbers every change
 * with a sequence. A client keeps the cursor of the last change it applied and, on reconnect, asks
 * for everything after it. The daemon answers with a delta (the keys that changed since, each once)
 * or, when it cannot (another daemon run, a cursor older than what it kept, a cursor from the
 * future), a snapshot: the whole collection plus a fresh cursor.
 *
 * Pure and shared: the daemon keeps a StreamLog per stream; the phone compares cursors with
 * compareSyncCursor. Nothing here does I/O.
 */

/** Epoch `e` names one run of a stream (a daemon start, a rebuilt timeline); `s` counts changes. */
export interface SyncCursor {
  e: string;
  s: number;
}

export type SyncSnapshotReason = "no_cursor" | "epoch" | "too_old" | "ahead";

export type SyncAnswer<K> =
  | {
      kind: "delta";
      /** Keys changed since the cursor and still present, oldest change first, each once. */
      changed: K[];
      /** Keys removed since the cursor, each once, never also in `changed`. */
      removed: K[];
      cursor: SyncCursor;
    }
  | { kind: "snapshot"; reason: SyncSnapshotReason; cursor: SyncCursor };

/**
 * Orders two cursors of the same stream. Different epochs are not comparable: null.
 */
export function compareSyncCursor(a: SyncCursor, b: SyncCursor): -1 | 0 | 1 | null {
  if (a.e !== b.e) return null;
  if (a.s === b.s) return 0;
  return a.s < b.s ? -1 : 1;
}

interface LogEntry<K> {
  seq: number;
  key: K;
  removed: boolean;
}

/**
 * The change log of one stream: a sequence and a bounded ring of the last `capacity` changes.
 * A cursor at or after the oldest kept change minus one gets a delta; an older one a snapshot.
 */
export class StreamLog<K> {
  readonly epoch: string;
  private readonly capacity: number;
  private readonly ring: LogEntry<K>[] = [];
  private head = 0;
  private seq = 0;

  constructor(options: { epoch: string; capacity: number }) {
    if (!options.epoch) throw new Error("StreamLog needs an epoch");
    if (!Number.isInteger(options.capacity) || options.capacity < 1) {
      throw new Error("StreamLog capacity must be a positive integer");
    }
    this.epoch = options.epoch;
    this.capacity = options.capacity;
  }

  get cursor(): SyncCursor {
    return { e: this.epoch, s: this.seq };
  }

  /** The oldest cursor that still gets a delta. */
  get floor(): number {
    return Math.max(0, this.seq - this.ring.length);
  }

  /** Records a change (or a removal) of `key`; returns the cursor just after it. */
  record(key: K, removed = false): SyncCursor {
    this.seq += 1;
    const entry = { seq: this.seq, key, removed };
    if (this.ring.length < this.capacity) {
      this.ring.push(entry);
    } else {
      this.ring[this.head] = entry;
      this.head = (this.head + 1) % this.capacity;
    }
    return this.cursor;
  }

  since(cursor: SyncCursor | null | undefined): SyncAnswer<K> {
    const now = this.cursor;
    if (!cursor) return { kind: "snapshot", reason: "no_cursor", cursor: now };
    if (cursor.e !== this.epoch) return { kind: "snapshot", reason: "epoch", cursor: now };
    if (!Number.isInteger(cursor.s) || cursor.s > this.seq) {
      return { kind: "snapshot", reason: "ahead", cursor: now };
    }
    if (cursor.s < this.floor) return { kind: "snapshot", reason: "too_old", cursor: now };
    // The last change of each key wins; order keys by that last change.
    const last = new Map<K, LogEntry<K>>();
    for (let i = 0; i < this.ring.length; i++) {
      const entry = this.ring[(this.head + i) % this.ring.length]!;
      if (entry.seq <= cursor.s) continue;
      last.delete(entry.key);
      last.set(entry.key, entry);
    }
    const changed: K[] = [];
    const removed: K[] = [];
    for (const entry of last.values()) (entry.removed ? removed : changed).push(entry.key);
    return { kind: "delta", changed, removed, cursor: now };
  }
}

function compareKeys(a: string, b: string): number {
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

/**
 * One page of a snapshot, keyed by a stable sort key (the Kubernetes `continue` token): keys
 * strictly after `after`, at most `limit`. Pages of an unchanged collection cover it exactly once;
 * changes made while paging arrive in the next delta from the snapshot's cursor.
 */
export function snapshotPage<T>(
  items: readonly T[],
  keyOf: (item: T) => string,
  after: string | null,
  limit: number,
): { items: T[]; next: string | null } {
  // Code-unit order, the same order as the `>` that finds where a page starts.
  const sorted = [...items].sort((a, b) => compareKeys(keyOf(a), keyOf(b)));
  const start = after === null ? 0 : sorted.findIndex((item) => keyOf(item) > after);
  const from = start < 0 ? sorted.length : start;
  const page = sorted.slice(from, from + Math.max(1, limit));
  const next = from + page.length < sorted.length ? keyOf(page[page.length - 1]!) : null;
  return { items: page, next };
}
