import { getDeviceCacheMaxBytes } from "./budget";

/**
 * R10: the one budget manager for phone.sqlite and the files it lists. Every cache that can be
 * rebuilt from the daemon registers here under a class; the classes give the eviction order:
 * tool bodies and sent images go first, then chat logs, then heads (the agent directory). Drafts,
 * the outbox and sync cursors are not in any class: they are never evicted.
 *
 * Each cache still picks its own victims (least recently used); the manager decides how much room
 * each one has and asks the cheaper classes to give room back before a dearer class evicts. Every
 * eviction is recorded with what went, so the app can say what it dropped.
 */
export type PhoneBudgetClass = "body" | "image" | "log" | "heads";

/** Lowest first: a class is trimmed before any class after it. */
export const PHONE_BUDGET_EVICTION_ORDER: readonly PhoneBudgetClass[] = [
  "body",
  "image",
  "log",
  "heads",
];

export interface PhoneEviction {
  class: PhoneBudgetClass;
  /** Plain words for what went, e.g. "tool bodies", "chat pages", "whole host cache". */
  what: string;
  count: number;
  bytes: number;
  at: number;
}

export interface PhoneBudgetParticipant {
  usedBytes(): number;
  /** Evicts down to at most `maxBytes` (least recently used first) and records what went. */
  trimTo?(maxBytes: number): Promise<void> | void;
}

const RECENT_EVICTIONS = 50;

export class PhoneBudget {
  private readonly participants = new Map<
    string,
    { cls: PhoneBudgetClass; participant: PhoneBudgetParticipant }
  >();
  private readonly listeners = new Set<(eviction: PhoneEviction) => void>();
  private readonly recent: PhoneEviction[] = [];

  constructor(
    private readonly totalMaxBytes: () => number = getDeviceCacheMaxBytes,
    private readonly now: () => number = Date.now,
  ) {}

  maxBytes(): number {
    return Math.max(this.totalMaxBytes(), 0);
  }

  /** Registers a cache; returns the unregister function. */
  register(name: string, cls: PhoneBudgetClass, participant: PhoneBudgetParticipant): () => void {
    const entry = { cls, participant };
    this.participants.set(name, entry);
    return () => {
      if (this.participants.get(name) === entry) this.participants.delete(name);
    };
  }

  usedBytes(cls?: PhoneBudgetClass): number {
    let total = 0;
    for (const entry of this.participants.values()) {
      if (cls === undefined || entry.cls === cls) total += entry.participant.usedBytes();
    }
    return total;
  }

  /**
   * Room a cache in `cls` may use, given what the others hold now. `excludeName` is the asking
   * cache itself (its own bytes are what it is fitting).
   */
  allowance(excludeName: string): number {
    let others = 0;
    for (const [name, entry] of this.participants) {
      if (name !== excludeName) others += entry.participant.usedBytes();
    }
    return Math.max(this.maxBytes() - others, 0);
  }

  /**
   * Before `name` grows to `projectedBytes`, asks the classes evicted earlier than its own to
   * give room back, lowest class first. Never trims its own class or a dearer one.
   */
  async reclaimFor(name: string, projectedBytes: number): Promise<void> {
    const self = this.participants.get(name);
    if (!self) return;
    const rank = PHONE_BUDGET_EVICTION_ORDER.indexOf(self.cls);
    for (const cls of PHONE_BUDGET_EVICTION_ORDER.slice(0, rank)) {
      const over = projectedBytes + this.usedBytesExcept(name) - this.maxBytes();
      if (over <= 0) return;
      for (const [otherName, entry] of this.participants) {
        if (otherName === name || entry.cls !== cls || !entry.participant.trimTo) continue;
        const used = entry.participant.usedBytes();
        const stillOver = projectedBytes + this.usedBytesExcept(name) - this.maxBytes();
        if (stillOver <= 0) return;
        await entry.participant.trimTo(Math.max(used - stillOver, 0));
      }
    }
  }

  recordEviction(eviction: Omit<PhoneEviction, "at">): void {
    if (eviction.count <= 0) return;
    const recorded: PhoneEviction = { ...eviction, at: this.now() };
    this.recent.push(recorded);
    if (this.recent.length > RECENT_EVICTIONS)
      this.recent.splice(0, this.recent.length - RECENT_EVICTIONS);
    console.info(
      `[phone-budget] evicted ${recorded.count} ${recorded.what} (${recorded.class}, ${recorded.bytes} bytes)`,
    );
    for (const listener of this.listeners) {
      try {
        listener(recorded);
      } catch {
        // A listener's failure must not stop the eviction.
      }
    }
  }

  getLastEvictions(): readonly PhoneEviction[] {
    return this.recent;
  }

  subscribe(listener: (eviction: PhoneEviction) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private usedBytesExcept(name: string): number {
    let total = 0;
    for (const [other, entry] of this.participants) {
      if (other !== name) total += entry.participant.usedBytes();
    }
    return total;
  }
}

let shared: PhoneBudget | null = null;

export function getPhoneBudget(): PhoneBudget {
  shared ??= new PhoneBudget();
  return shared;
}

export function setPhoneBudgetForTests(budget: PhoneBudget | null): void {
  shared = budget;
}
