import type { ReconnectTimingRecord } from "@getpaseo/client";

/**
 * Reconnect timing records on the phone (measurement only). Kept in memory and written to
 * key-value storage a moment later, never on the connect path. Bounded: the newest
 * `maxRecords` (2,000) and nothing older than `maxAgeMs` (14 days). Each record remembers its
 * host and whether the daemon has it yet.
 */

export interface ReconnectTimingStorage {
  getItem: (key: string) => Promise<string | null>;
  setItem: (key: string, value: string) => Promise<void>;
}

export interface StoredReconnectTiming {
  /** The host's serverId. */
  s: string;
  /** The daemon acknowledged it. */
  sent: boolean;
  r: ReconnectTimingRecord;
}

export interface ReconnectTimingStoreOptions {
  storage: ReconnectTimingStorage;
  key?: string;
  maxRecords?: number;
  maxAgeMs?: number;
  /** Writes wait this long so a burst of records is one write. */
  writeDelayMs?: number;
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
}

export const RECONNECT_TIMING_STORAGE_KEY = "paseo.reconnect-timing.v1";
const DEFAULT_MAX_RECORDS = 2_000;
const DEFAULT_MAX_AGE_MS = 14 * 24 * 60 * 60 * 1000;
const DEFAULT_WRITE_DELAY_MS = 2_000;

function isStoredEntry(value: unknown): value is StoredReconnectTiming {
  if (!value || typeof value !== "object") return false;
  const entry = value as Partial<StoredReconnectTiming>;
  return (
    typeof entry.s === "string" &&
    typeof entry.sent === "boolean" &&
    !!entry.r &&
    typeof entry.r === "object" &&
    typeof entry.r.id === "string" &&
    typeof entry.r.at === "string"
  );
}

export class ReconnectTimingStore {
  private entries: StoredReconnectTiming[] = [];
  private loaded: Promise<void> | null = null;
  private writeTimer: unknown = null;
  private readonly key: string;
  private readonly maxRecords: number;
  private readonly maxAgeMs: number;
  private readonly writeDelayMs: number;
  private readonly now: () => number;
  private readonly setTimer: (fn: () => void, ms: number) => unknown;
  private readonly clearTimer: (handle: unknown) => void;

  constructor(private readonly options: ReconnectTimingStoreOptions) {
    this.key = options.key ?? RECONNECT_TIMING_STORAGE_KEY;
    this.maxRecords = options.maxRecords ?? DEFAULT_MAX_RECORDS;
    this.maxAgeMs = options.maxAgeMs ?? DEFAULT_MAX_AGE_MS;
    this.writeDelayMs = options.writeDelayMs ?? DEFAULT_WRITE_DELAY_MS;
    this.now = options.now ?? Date.now;
    this.setTimer = options.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
    this.clearTimer =
      options.clearTimer ?? ((handle) => clearTimeout(handle as ReturnType<typeof setTimeout>));
  }

  /** Reads what an earlier run stored (once). Records added before it finished are kept after them. */
  load(): Promise<void> {
    this.loaded ??= this.readStored();
    return this.loaded;
  }

  private async readStored(): Promise<void> {
    let stored: StoredReconnectTiming[] = [];
    try {
      const raw = await this.options.storage.getItem(this.key);
      const parsed: unknown = raw ? JSON.parse(raw) : [];
      stored = Array.isArray(parsed) ? parsed.filter(isStoredEntry) : [];
    } catch {
      // Unreadable storage: start empty; the next write replaces it.
    }
    const fresh = new Set(this.entries.map((entry) => entry.r.id));
    this.entries = [...stored.filter((entry) => !fresh.has(entry.r.id)), ...this.entries];
    this.prune();
  }

  /** Synchronous; the write happens later. */
  add(serverId: string, record: ReconnectTimingRecord): void {
    this.entries.push({ s: serverId, sent: false, r: record });
    this.prune();
    this.scheduleWrite();
  }

  /** The oldest records the daemon of `serverId` does not have yet. */
  unsent(serverId: string, limit: number): ReconnectTimingRecord[] {
    const out: ReconnectTimingRecord[] = [];
    for (const entry of this.entries) {
      if (out.length >= limit) break;
      if (!entry.sent && entry.s === serverId) out.push(entry.r);
    }
    return out;
  }

  markSent(ids: ReadonlyArray<string>): void {
    const wanted = new Set(ids);
    let changed = false;
    for (const entry of this.entries) {
      if (!entry.sent && wanted.has(entry.r.id)) {
        entry.sent = true;
        changed = true;
      }
    }
    if (changed) this.scheduleWrite();
  }

  /** Every record kept, oldest first. */
  all(): ReadonlyArray<StoredReconnectTiming> {
    return this.entries;
  }

  /** Writes now (tests, and when the app goes to the back). */
  async flush(): Promise<void> {
    if (this.writeTimer !== null) {
      this.clearTimer(this.writeTimer);
      this.writeTimer = null;
    }
    await this.load();
    await this.options.storage.setItem(this.key, JSON.stringify(this.entries)).catch(() => {
      // Measurement only: a failed write loses records, nothing else.
    });
  }

  private scheduleWrite(): void {
    if (this.writeTimer !== null) return;
    this.writeTimer = this.setTimer(() => {
      this.writeTimer = null;
      void this.flush();
    }, this.writeDelayMs);
  }

  private prune(): void {
    const oldest = this.now() - this.maxAgeMs;
    let kept = this.entries.filter((entry) => {
      const at = Date.parse(entry.r.at);
      return Number.isNaN(at) || at >= oldest;
    });
    if (kept.length > this.maxRecords) kept = kept.slice(kept.length - this.maxRecords);
    this.entries = kept;
  }
}
