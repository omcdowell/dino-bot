import { describe, expect, it } from "vitest";
import type { PersistStorage, StorageValue } from "zustand/middleware";
import {
  createDraftPersistStorage,
  DRAFT_PERSIST_INTERVAL_MS,
  DRAFT_PERSIST_RETRY_MS,
  type PersistenceScheduler,
} from "./persistence";

interface DraftState {
  text: string;
}

function createDraftPersistence() {
  let nowMs = 0;
  let saved: StorageValue<DraftState> | null = null;
  let scheduled: { callback: () => void; dueAt: number } | null = null;
  const storage: PersistStorage<DraftState> = {
    getItem: () => saved,
    setItem: (_name, value) => {
      saved = value;
    },
    removeItem: () => {
      saved = null;
    },
  };
  const scheduler: PersistenceScheduler = {
    now: () => nowMs,
    schedule: (callback, delayMs) => (scheduled = { callback, dueAt: nowMs + delayMs }),
    cancel: () => {
      scheduled = null;
    },
  };
  const drafts = createDraftPersistStorage(storage, scheduler);

  return {
    save(text: string) {
      drafts.setItem("drafts", { state: { text } });
    },
    remove() {
      drafts.removeItem("drafts");
    },
    flush() {
      return drafts.flush();
    },
    advance(ms: number) {
      nowMs += ms;
      if (scheduled && scheduled.dueAt <= nowMs) {
        const { callback } = scheduled;
        scheduled = null;
        callback();
      }
    },
    text() {
      return saved?.state.text ?? null;
    },
  };
}

describe("draft persistence", () => {
  it("checkpoints the first change and the latest change in each interval", () => {
    const drafts = createDraftPersistence();

    drafts.save("a");
    drafts.save("ab");
    drafts.save("abc");
    expect(drafts.text()).toBe("a");

    drafts.advance(DRAFT_PERSIST_INTERVAL_MS - 1);
    expect(drafts.text()).toBe("a");

    drafts.advance(1);
    expect(drafts.text()).toBe("abc");
  });

  it("does not restore a pending draft after storage is cleared", () => {
    const drafts = createDraftPersistence();

    drafts.save("first checkpoint");
    drafts.save("pending checkpoint");
    drafts.remove();
    drafts.advance(DRAFT_PERSIST_INTERVAL_MS);

    expect(drafts.text()).toBeNull();
  });

  it("continues checkpointing the latest change across consecutive intervals", () => {
    const drafts = createDraftPersistence();

    drafts.save("first");
    drafts.save("first interval");
    drafts.advance(DRAFT_PERSIST_INTERVAL_MS);
    expect(drafts.text()).toBe("first interval");

    drafts.save("second");
    drafts.save("second interval");
    drafts.advance(DRAFT_PERSIST_INTERVAL_MS);
    expect(drafts.text()).toBe("second interval");
  });

  it("flushes the latest pending change before the interval ends", async () => {
    const drafts = createDraftPersistence();

    drafts.save("first checkpoint");
    drafts.save("pending checkpoint");
    await drafts.flush();

    expect(drafts.text()).toBe("pending checkpoint");
  });

  it("a flush waits for a checkpoint already on its way to disk", async () => {
    const disk: { saved: StorageValue<DraftState> | null } = { saved: null };
    let land: (() => void) | null = null;
    const storage: PersistStorage<DraftState> = {
      getItem: () => disk.saved,
      setItem: (_name, value) =>
        new Promise<void>((resolve) => {
          land = () => {
            disk.saved = value;
            resolve();
          };
        }),
      removeItem: () => undefined,
    };
    const drafts = createDraftPersistStorage(storage);
    // The first change is written at once; the store has not answered yet.
    void drafts.setItem("drafts", { state: { text: "typed" } });
    let flushed = false;
    const flush = (async () => {
      await drafts.flush();
      flushed = true;
    })();
    await Promise.resolve();
    expect(flushed).toBe(false);
    land!();
    await flush;
    expect(disk.saved?.state.text).toBe("typed");
  });

  it("tries a failed write again, so a cleared draft does not come back after a restart", async () => {
    let nowMs = 0;
    let scheduled: { callback: () => void; dueAt: number } | null = null;
    const disk: { saved: StorageValue<DraftState> | null } = {
      saved: { state: { text: "sent message" }, version: 0 },
    };
    let failNext = true;
    const storage: PersistStorage<DraftState> = {
      getItem: () => disk.saved,
      setItem: (_name, value) => {
        if (failNext) {
          failNext = false;
          return Promise.reject(new Error("database is locked"));
        }
        disk.saved = value;
      },
      removeItem: () => undefined,
    };
    const drafts = createDraftPersistStorage(storage, {
      now: () => nowMs,
      schedule: (callback, delayMs) => (scheduled = { callback, dueAt: nowMs + delayMs }),
      cancel: () => {
        scheduled = null;
      },
    });
    // The composer cleared after a send; that write fails.
    await drafts.setItem("drafts", { state: { text: "" } });
    expect(disk.saved?.state.text).toBe("sent message");
    expect(scheduled).not.toBeNull();
    nowMs += DRAFT_PERSIST_RETRY_MS;
    scheduled!.callback();
    await drafts.flush();
    expect(disk.saved?.state.text).toBe("");
  });

  it("does not retry a failed write that a newer one replaced", async () => {
    const written: string[] = [];
    let failNext = true;
    const storage: PersistStorage<DraftState> = {
      getItem: () => null,
      setItem: (_name, value) => {
        if (failNext) {
          failNext = false;
          return Promise.reject(new Error("database is locked"));
        }
        written.push(value.state.text);
      },
      removeItem: () => undefined,
    };
    const drafts = createDraftPersistStorage(storage);
    const first = drafts.setItem("drafts", { state: { text: "old" } });
    void drafts.setItem("drafts", { state: { text: "new" } });
    await first;
    await drafts.flush();
    expect(written).toEqual(["new"]);
  });
});

/** OA3: an automatic OTA restart waits while a draft change has not reached disk. */
describe("draft persistence: hasUnsavedWrites", () => {
  it("is true from a change until it is written, and while a failed write waits to retry", async () => {
    let nowMs = 0;
    let scheduled: { callback: () => void } | null = null;
    let failNext = false;
    const storage: PersistStorage<DraftState> = {
      getItem: () => null,
      setItem: () =>
        failNext ? ((failNext = false), Promise.reject(new Error("locked"))) : undefined,
      removeItem: () => undefined,
    };
    const drafts = createDraftPersistStorage(storage, {
      now: () => nowMs,
      schedule: (callback) => (scheduled = { callback }),
      cancel: () => {
        scheduled = null;
      },
    });
    expect(drafts.hasUnsavedWrites()).toBe(false);
    await drafts.setItem("drafts", { state: { text: "a" } }); // first write goes at once
    expect(drafts.hasUnsavedWrites()).toBe(false);
    void drafts.setItem("drafts", { state: { text: "ab" } }); // within the interval: waits
    expect(drafts.hasUnsavedWrites()).toBe(true);
    failNext = true;
    nowMs += DRAFT_PERSIST_INTERVAL_MS;
    await drafts.flush();
    expect(drafts.hasUnsavedWrites()).toBe(true); // failed, retry scheduled
    expect(scheduled).not.toBeNull();
    await drafts.flush();
    expect(drafts.hasUnsavedWrites()).toBe(false);
  });
});
