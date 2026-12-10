import { describe, expect, test } from "vitest";
import { compareSyncCursor, snapshotPage, StreamLog, type SyncCursor } from "./sync-cursor.js";

// Property tests over seeded random histories (no extra dependency). A failure prints its seed.
function prng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

type State = Map<string, number>;

/** Server-side model: key -> version. Removal deletes. */
function applyOp(state: State, key: string, removed: boolean, version: number): void {
  if (removed) state.delete(key);
  else state.set(key, version);
}

describe("StreamLog cursor maths (property)", () => {
  test("a replica at any past cursor converges after applying the answer", () => {
    for (let seed = 1; seed <= 300; seed++) {
      const rand = prng(seed);
      const capacity = 1 + Math.floor(rand() * 40);
      const keys = 1 + Math.floor(rand() * 12);
      const log = new StreamLog<string>({ epoch: `e${seed}`, capacity });
      const server: State = new Map();
      // Every state the server passed through, with its cursor: a replica could be at any of them.
      const history: Array<{ cursor: SyncCursor; state: State }> = [
        { cursor: log.cursor, state: new Map() },
      ];
      const steps = Math.floor(rand() * 120);
      for (let i = 0; i < steps; i++) {
        const key = `k${Math.floor(rand() * keys)}`;
        const removed = server.has(key) && rand() < 0.25;
        const cursor = log.record(key, removed);
        applyOp(server, key, removed, cursor.s);
        history.push({ cursor, state: new Map(server) });
      }
      for (const point of history) {
        const answer = log.since(point.cursor);
        const replica = new Map(point.state);
        if (answer.kind === "snapshot") {
          expect(answer.reason, `seed ${seed}`).toBe("too_old");
          expect(point.cursor.s, `seed ${seed}`).toBeLessThan(log.floor);
          replica.clear();
          for (const [k, v] of server) replica.set(k, v);
        } else {
          expect(point.cursor.s, `seed ${seed}`).toBeGreaterThanOrEqual(log.floor);
          // Each key once, and never both changed and removed.
          const all = [...answer.changed, ...answer.removed];
          expect(new Set(all).size, `seed ${seed}`).toBe(all.length);
          for (const k of answer.removed) replica.delete(k);
          // The daemon reads the current value of each changed key at answer time.
          for (const k of answer.changed) replica.set(k, server.get(k)!);
          // A removed key is absent now; a changed key is present now.
          for (const k of answer.removed) expect(server.has(k), `seed ${seed}`).toBe(false);
          for (const k of answer.changed) expect(server.has(k), `seed ${seed}`).toBe(true);
        }
        expect(replica, `seed ${seed} cursor ${point.cursor.s}`).toEqual(server);
        expect(answer.cursor).toEqual(log.cursor);
      }
    }
  });

  test("the current cursor gets an empty delta; cursors only move forward", () => {
    for (let seed = 1; seed <= 100; seed++) {
      const rand = prng(seed);
      const log = new StreamLog<number>({ epoch: "x", capacity: 1 + Math.floor(rand() * 8) });
      let previous = log.cursor;
      for (let i = 0; i < 50; i++) {
        const next = log.record(Math.floor(rand() * 5));
        expect(compareSyncCursor(previous, next)).toBe(-1);
        previous = next;
        const answer = log.since(log.cursor);
        expect(answer).toEqual({ kind: "delta", changed: [], removed: [], cursor: log.cursor });
      }
    }
  });

  test("delta keys are ordered by their last change", () => {
    const log = new StreamLog<string>({ epoch: "x", capacity: 10 });
    log.record("a");
    log.record("b");
    log.record("a");
    log.record("c", true);
    const answer = log.since({ e: "x", s: 0 });
    expect(answer).toMatchObject({ kind: "delta", changed: ["b", "a"], removed: ["c"] });
  });

  test("another epoch, a cursor from the future, or none gets a snapshot", () => {
    const log = new StreamLog<string>({ epoch: "now", capacity: 4 });
    log.record("a");
    expect(log.since({ e: "before", s: 1 })).toMatchObject({ kind: "snapshot", reason: "epoch" });
    expect(log.since({ e: "now", s: 2 })).toMatchObject({ kind: "snapshot", reason: "ahead" });
    expect(log.since({ e: "now", s: 0.5 })).toMatchObject({ kind: "snapshot", reason: "ahead" });
    expect(log.since(null)).toMatchObject({ kind: "snapshot", reason: "no_cursor" });
    expect(compareSyncCursor({ e: "a", s: 1 }, { e: "b", s: 1 })).toBeNull();
  });

  test("the floor is exactly the oldest cursor that still gets a delta", () => {
    for (let capacity = 1; capacity <= 6; capacity++) {
      const log = new StreamLog<string>({ epoch: "x", capacity });
      for (let i = 0; i < 20; i++) log.record(`k${i % 3}`);
      expect(log.floor).toBe(20 - capacity);
      expect(log.since({ e: "x", s: log.floor }).kind).toBe("delta");
      expect(log.since({ e: "x", s: log.floor - 1 }).kind).toBe("snapshot");
    }
  });
});

describe("snapshotPage (property)", () => {
  test("pages cover every item exactly once, in key order", () => {
    for (let seed = 1; seed <= 200; seed++) {
      const rand = prng(seed);
      const count = Math.floor(rand() * 60);
      const items = Array.from({ length: count }, (_, i) => ({ id: `id-${(i * 7919) % 1000}` }));
      const unique = [...new Map(items.map((item) => [item.id, item])).values()];
      const limit = 1 + Math.floor(rand() * 9);
      const seen: string[] = [];
      let after: string | null = null;
      for (let guard = 0; guard < 1000; guard++) {
        const page = snapshotPage(unique, (item) => item.id, after, limit);
        expect(page.items.length).toBeLessThanOrEqual(limit);
        seen.push(...page.items.map((item) => item.id));
        if (page.next === null) break;
        after = page.next;
      }
      expect(seen, `seed ${seed}`).toEqual(unique.map((item) => item.id).sort());
    }
  });
});
