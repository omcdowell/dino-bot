import type { PersistStorage } from "zustand/middleware";

export const DRAFT_PERSIST_INTERVAL_MS = 200;
/** A failed draft write is tried again after this long. */
export const DRAFT_PERSIST_RETRY_MS = 1000;
export interface PersistenceScheduler {
  now: () => number;
  schedule: (callback: () => void, delayMs: number) => unknown;
  cancel: (handle: unknown) => void;
}

export interface DraftPersistStorage<T> extends PersistStorage<T> {
  flush: () => Promise<void>;
  /** A change is waiting to be written, being written, or waiting to retry a failed write. */
  hasUnsavedWrites: () => boolean;
}

let nextSystemTimerId = 0;
const systemTimers = new Map<number, ReturnType<typeof setTimeout>>();
const systemScheduler: PersistenceScheduler = {
  now: Date.now,
  schedule: (callback, delayMs) => {
    const id = nextSystemTimerId++;
    systemTimers.set(
      id,
      setTimeout(() => {
        systemTimers.delete(id);
        callback();
      }, delayMs),
    );
    return id;
  },
  cancel: (handle) => {
    if (typeof handle !== "number") return;
    const timer = systemTimers.get(handle);
    if (timer === undefined) return;
    clearTimeout(timer);
    systemTimers.delete(handle);
  },
};

export function createDraftPersistStorage<T>(
  storage: PersistStorage<T>,
  scheduler?: PersistenceScheduler,
): DraftPersistStorage<T>;
export function createDraftPersistStorage<T>(
  storage: PersistStorage<T> | undefined,
  scheduler?: PersistenceScheduler,
): DraftPersistStorage<T> | undefined;
export function createDraftPersistStorage<T>(
  storage: PersistStorage<T> | undefined,
  scheduler: PersistenceScheduler = systemScheduler,
): DraftPersistStorage<T> | undefined {
  if (!storage) {
    return undefined;
  }

  let pending: { name: string; value: Parameters<typeof storage.setItem>[1] } | null = null;
  let timer: unknown = null;
  let lastWriteAt = -Infinity;
  // Bumped by every setItem/removeItem, so a failed write is retried only while it is the latest.
  let generation = 0;
  // Writes on their way to disk: flush waits for them too, so a flush means everything is stored.
  const inFlight = new Set<Promise<void>>();

  const cancelTimer = () => {
    if (timer !== null) {
      scheduler.cancel(timer);
      timer = null;
    }
  };
  const flush = async (): Promise<void> => {
    cancelTimer();
    const write = pending;
    pending = null;
    if (!write) {
      await Promise.all(inFlight);
      return;
    }
    lastWriteAt = scheduler.now();
    const writtenGeneration = generation;
    const run = (async () => {
      try {
        await storage.setItem(write.name, write.value);
      } catch (error) {
        console.warn("[DraftStore] Failed to persist draft checkpoint", error);
        // PL1: try again unless something newer replaced it. Dropping it left the old draft on
        // disk (a sent message's text came back after a restart and was glued to the next one).
        if (generation === writtenGeneration && pending === null) {
          pending = write;
          timer ??= scheduler.schedule(() => {
            void flush();
          }, DRAFT_PERSIST_RETRY_MS);
        }
      }
    })();
    inFlight.add(run);
    try {
      await Promise.all(inFlight);
    } finally {
      inFlight.delete(run);
    }
  };

  return {
    getItem: (name) => storage.getItem(name),
    setItem: (name, value) => {
      generation += 1;
      pending = { name, value };
      const delay = DRAFT_PERSIST_INTERVAL_MS - (scheduler.now() - lastWriteAt);
      if (delay <= 0) {
        return flush();
      }
      timer ??= scheduler.schedule(() => {
        void flush();
      }, delay);
    },
    removeItem: (name) => {
      generation += 1;
      cancelTimer();
      pending = null;
      lastWriteAt = scheduler.now();
      return storage.removeItem(name);
    },
    flush,
    hasUnsavedWrites: () => pending !== null || inFlight.size > 0,
  };
}
