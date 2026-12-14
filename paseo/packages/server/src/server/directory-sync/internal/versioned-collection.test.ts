import { describe, expect, test } from "vitest";
import { VersionedCollection } from "./versioned-collection.js";

describe("VersionedCollection", () => {
  test("returns only each entity's latest visible snapshot after a sequence", () => {
    const collection = new VersionedCollection<{ id: string; title: string }>({
      getId: (value) => value.id,
    });
    collection.replace({ id: "one", title: "first" });
    const cursor = collection.headSeq;
    collection.replace({ id: "one", title: "second" });
    collection.replace({ id: "one", title: "latest" });
    collection.replace({ id: "two", title: "other" });

    expect(collection.readAfter(cursor)).toEqual({
      mode: "changes",
      headSeq: 4,
      values: [
        { seq: 3, value: { id: "one", title: "latest" } },
        { seq: 4, value: { id: "two", title: "other" } },
      ],
      removals: [],
    });
  });

  test("does not advance for an unchanged projection or repeated removal", () => {
    const collection = new VersionedCollection<{ id: string; title: string }>({
      getId: (value) => value.id,
    });
    expect(collection.replace({ id: "one", title: "same" })?.seq).toBe(1);
    expect(collection.replace({ id: "one", title: "same" })).toBeNull();
    expect(collection.remove("one")?.seq).toBe(2);
    expect(collection.remove("one")).toBeNull();
    expect(collection.headSeq).toBe(2);
  });

  test("returns tombstones and lets a later value replace them", () => {
    const collection = new VersionedCollection<{ id: string; title: string }>({
      getId: (value) => value.id,
    });
    collection.replace({ id: "one", title: "before" });
    collection.remove("one");
    expect(collection.readAfter(1)).toEqual({
      mode: "changes",
      headSeq: 2,
      values: [],
      removals: [{ id: "one", seq: 2 }],
    });

    collection.replace({ id: "one", title: "after" });
    expect(collection.readAfter(2)).toEqual({
      mode: "changes",
      headSeq: 3,
      values: [{ seq: 3, value: { id: "one", title: "after" } }],
      removals: [],
    });
  });

  test("falls back to a latest snapshot when a required tombstone expired", () => {
    const collection = new VersionedCollection<{ id: string }>({
      getId: (value) => value.id,
      maxTombstones: 1,
    });
    collection.replace({ id: "one" });
    collection.replace({ id: "two" });
    collection.remove("one");
    collection.remove("two");

    expect(collection.readAfter(2)).toEqual({
      mode: "snapshot",
      reason: "cursor_expired",
      headSeq: 4,
      values: [],
      removals: [],
    });
  });

  test("reads every entity's latest change in seq order after random updates and removals", () => {
    let state = 11;
    const next = (n: number) => {
      state = (state * 1103515245 + 12345) % 2147483648;
      return Math.floor((state / 2147483648) * n);
    };
    const collection = new VersionedCollection<{ id: string; v: number }>({
      getId: (value) => value.id,
      maxTombstones: 40,
    });
    const latest = new Map<string, { seq: number; value: { id: string; v: number } }>();
    const removed = new Map<string, number>();
    for (let step = 0; step < 3000; step++) {
      const id = `w${next(60)}`;
      if (next(4) === 0) {
        const change = collection.remove(id);
        if (change) {
          latest.delete(id);
          removed.set(id, change.seq);
        }
      } else {
        const change = collection.replace({ id, v: next(3) });
        if (change) {
          latest.set(id, { seq: change.seq, value: change.value });
          removed.delete(id);
        }
      }
      if (step % 50 !== 0) continue;
      const snapshot = collection.readSnapshot();
      expect(snapshot.values).toEqual(
        [...latest.values()].sort((left, right) => left.seq - right.seq),
      );
      for (const after of [
        0,
        collection.headSeq - 30,
        collection.headSeq - 3,
        collection.headSeq,
      ]) {
        const read = collection.readAfter(after);
        if (read.mode === "snapshot") continue;
        expect(read.values).toEqual(snapshot.values.filter((entry) => entry.seq > after));
        expect(read.removals).toEqual(
          [...removed]
            .map(([removedId, seq]) => ({ id: removedId, seq }))
            .filter((entry) => entry.seq > after)
            .sort((left, right) => left.seq - right.seq),
        );
      }
    }
  });
});
