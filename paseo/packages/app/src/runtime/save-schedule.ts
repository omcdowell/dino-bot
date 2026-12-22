/**
 * When a device cache writes (offline-save, 2026-12-19).
 *
 * Changes are batched: a write runs `delayMs` after the first change, and later changes join it,
 * so a streaming reply writes about once per `delayMs` instead of once per token.
 *
 * A first copy (a row or query the device has no saved copy of yet) is written on the next tick
 * instead. The only other save happens while the page unloads, and Chromium drops IndexedDB
 * writes started then: with only the batch delay, a chat opened less than `delayMs` before the tab
 * closed was never saved and showed a spinner offline. A phone killed in the background loses the
 * same window. Each key is a first copy at most once per session (`firstCopy`), so a store that
 * keeps failing, or a query left out by a byte limit, falls back to the batch delay.
 */
export interface SaveSchedule {
  /** A change: write within `delayMs` (joins a write already scheduled). */
  later(): void;
  /** A first copy: write on the next tick (takes over a batched write already scheduled). */
  soon(): void;
  /** True the first time `key` is seen this session, so the caller asks for `soon()`. */
  firstCopy(key: string): boolean;
  /** Marks `key` as saved, so a change to it is batched (a copy read from the device). */
  markSaved(key: string): void;
  /** Forgets `key` (its saved copy was removed): its next copy is a first copy again. */
  forget(key: string): void;
  /**
   * Runs a scheduled write now, synchronously up to the write's first `await`: a write to a
   * synchronous store (localStorage) is done when this returns, which the page-hide handler needs.
   * Resolves when it is done.
   */
  flush(): Promise<void>;
  /** Drops a scheduled write. */
  cancel(): void;
  /** Whether a write is scheduled. */
  scheduled(): boolean;
}

export function createSaveSchedule(
  write: () => Promise<unknown> | unknown,
  delayMs: number,
): SaveSchedule {
  let timer: ReturnType<typeof setTimeout> | null = null;
  let urgent = false;
  const seen = new Set<string>();

  const run = () => {
    timer = null;
    urgent = false;
    return Promise.resolve()
      .then(write)
      .then(
        () => undefined,
        () => undefined,
      );
  };
  const settle = (work: () => Promise<unknown> | unknown): Promise<void> => {
    try {
      return Promise.resolve(work()).then(
        () => undefined,
        () => undefined,
      );
    } catch {
      return Promise.resolve();
    }
  };
  const arm = (ms: number) => {
    timer = setTimeout(() => void run(), ms);
  };

  return {
    later() {
      if (timer) return;
      arm(delayMs);
    },
    soon() {
      if (urgent) return;
      if (timer) clearTimeout(timer);
      urgent = true;
      arm(0);
    },
    firstCopy(key) {
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    },
    markSaved(key) {
      seen.add(key);
    },
    forget(key) {
      seen.delete(key);
    },
    flush() {
      if (!timer) return Promise.resolve();
      clearTimeout(timer);
      timer = null;
      urgent = false;
      return settle(write);
    },
    cancel() {
      if (timer) clearTimeout(timer);
      timer = null;
      urgent = false;
    },
    scheduled() {
      return timer !== null;
    },
  };
}
