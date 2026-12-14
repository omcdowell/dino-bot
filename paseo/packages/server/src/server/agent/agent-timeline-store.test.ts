import { describe, expect, it } from "vitest";
import { InMemoryAgentTimelineStore } from "./agent-timeline-store.js";
import { selectProjectedTimelinePage } from "./timeline-projection.js";

describe("InMemoryAgentTimelineStore", () => {
  it("clamps an overshooting before cursor into the bounded tail window", () => {
    const store = new InMemoryAgentTimelineStore();
    store.initialize("agent-1", {
      epoch: "epoch-1",
      nextSeq: 8,
      rows: [
        {
          seq: 5,
          timestamp: "2026-01-01T00:00:00.000Z",
          item: { type: "assistant_message", text: "five", messageId: "five" },
        },
        {
          seq: 6,
          timestamp: "2026-01-01T00:00:01.000Z",
          item: { type: "assistant_message", text: "six", messageId: "six" },
        },
        {
          seq: 7,
          timestamp: "2026-01-01T00:00:02.000Z",
          item: { type: "assistant_message", text: "seven", messageId: "seven" },
        },
      ],
    });

    const result = store.fetch("agent-1", {
      direction: "before",
      cursor: { epoch: "epoch-1", seq: 100 },
      limit: 2,
    });

    expect(result).toMatchObject({
      epoch: "epoch-1",
      direction: "before",
      reset: false,
      staleCursor: false,
      gap: false,
      window: { minSeq: 5, maxSeq: 7, nextSeq: 8 },
      hasOlder: true,
      hasNewer: false,
      rows: [
        {
          seq: 6,
          timestamp: "2026-01-01T00:00:01.000Z",
          item: { type: "assistant_message", text: "six", messageId: "six" },
        },
        {
          seq: 7,
          timestamp: "2026-01-01T00:00:02.000Z",
          item: { type: "assistant_message", text: "seven", messageId: "seven" },
        },
      ],
    });
  });

  it("returns a bounded reset window when an after cursor is behind retained history", () => {
    const store = new InMemoryAgentTimelineStore();
    store.initialize("agent-1", {
      epoch: "epoch-1",
      nextSeq: 8,
      rows: [
        {
          seq: 5,
          timestamp: "2026-01-01T00:00:00.000Z",
          item: { type: "assistant_message", text: "five", messageId: "five" },
        },
        {
          seq: 6,
          timestamp: "2026-01-01T00:00:01.000Z",
          item: { type: "assistant_message", text: "six", messageId: "six" },
        },
        {
          seq: 7,
          timestamp: "2026-01-01T00:00:02.000Z",
          item: { type: "assistant_message", text: "seven", messageId: "seven" },
        },
      ],
    });

    const result = store.fetch("agent-1", {
      direction: "after",
      cursor: { epoch: "epoch-1", seq: 1 },
      limit: 1,
    });

    expect(result).toMatchObject({
      epoch: "epoch-1",
      direction: "after",
      reset: true,
      staleCursor: false,
      gap: true,
      window: { minSeq: 5, maxSeq: 7, nextSeq: 8 },
      hasOlder: true,
      hasNewer: false,
      rows: [
        {
          seq: 7,
          timestamp: "2026-01-01T00:00:02.000Z",
          item: { type: "assistant_message", text: "seven", messageId: "seven" },
        },
      ],
    });
  });
});

describe("projected timeline retention", () => {
  it("retains one full tool state while streaming every source update", () => {
    const store = new InMemoryAgentTimelineStore();
    store.initialize("agent");
    for (let seq = 1; seq <= 2000; seq++) {
      const item = {
        type: "tool_call" as const,
        callId: "child",
        name: "task",
        status: "running" as const,
        error: null,
        detail: { type: "plain_text" as const, label: "Child", text: "x".repeat(seq * 128) },
      };
      expect(store.append("agent", item)).toMatchObject({ seq, item });
    }
    const result = store.fetch("agent", { limit: 0 });
    expect(result.rows).toHaveLength(1);
    expect(JSON.stringify(result.rows).length).toBeLessThan(260_000);
    expect(result.window.maxSeq).toBe(2000);
  });

  it("catches up a mid-message cursor with the complete projected message", () => {
    const store = new InMemoryAgentTimelineStore();
    store.initialize("agent", { epoch: "e" });
    store.append("agent", { type: "assistant_message", messageId: "m", text: "A" });
    store.append("agent", { type: "assistant_message", messageId: "m", text: "B" });
    expect(
      store.fetch("agent", { direction: "after", cursor: { epoch: "e", seq: 1 } }).rows,
    ).toMatchObject([
      {
        item: { text: "AB" },
        seqStart: 1,
        seqEnd: 2,
        sourceSeqRanges: [{ startSeq: 1, endSeq: 2 }],
      },
    ]);
  });
});

describe("projected sequence ownership", () => {
  it("preserves fetched coverage when another source chunk arrives", () => {
    const store = new InMemoryAgentTimelineStore();
    store.initialize("a");
    store.append("a", { type: "assistant_message", text: "A" });
    const before = store.fetch("a");
    store.append("a", { type: "assistant_message", text: "B" });
    expect(before.rows[0]).toMatchObject({
      item: { text: "A" },
      seqEnd: 1,
      sourceSeqRanges: [{ startSeq: 1, endSeq: 1 }],
    });
    expect(store.fetch("a").rows[0]).toMatchObject({
      item: { text: "AB" },
      seqEnd: 2,
      sourceSeqRanges: [{ startSeq: 1, endSeq: 2 }],
    });
  });
  it("preserves source positions when seeding a projected history whose last update is an earlier tool", () => {
    const store = new InMemoryAgentTimelineStore();
    store.initialize("a");
    const tool = {
      type: "tool_call" as const,
      callId: "t",
      name: "shell",
      error: null,
      detail: { type: "plain_text" as const, label: "work" },
    };
    store.append("a", { ...tool, status: "running" });
    store.append("a", { type: "assistant_message", text: "Answer" });
    store.append("a", { ...tool, status: "completed" });
    store.initialize("b", { rows: store.getRows("a") });
    expect(store.append("b", { type: "user_message", text: "next" }).seq).toBe(4);
    expect(store.fetch("b").rows.map((row) => row.seqStart)).toEqual([1, 2, 4]);
  });
  it("returns the last projected assistant message without joining different messages", () => {
    const store = new InMemoryAgentTimelineStore();
    store.initialize("a");
    store.append("a", { type: "assistant_message", messageId: "first", text: "First" });
    store.append("a", { type: "assistant_message", messageId: "second", text: "Sec" });
    store.append("a", { type: "assistant_message", messageId: "second", text: "ond" });
    expect(store.getLastAssistantMessage("a")).toBe("Second");
  });
});

it("includes transitive tool updates in a contiguous projected tail", () => {
  const store = new InMemoryAgentTimelineStore();
  store.initialize("a");
  const tool = (callId: string, status: "running" | "completed") => ({
    type: "tool_call" as const,
    callId,
    name: "shell",
    status,
    error: null,
    detail: { type: "plain_text" as const, label: "work" },
  });
  store.append("a", tool("first", "running"));
  store.append("a", tool("second", "running"));
  store.append("a", { type: "user_message", text: "Continue" });
  store.append("a", tool("first", "completed"));
  store.append("a", { type: "assistant_message", text: "Answer" });
  store.append("a", tool("second", "completed"));
  const tail = store.fetch("a", { limit: 1 });
  expect(tail.rows.map((row) => row.seqStart)).toEqual([1, 2, 3, 5]);
  expect(tail).toMatchObject({ startSeq: 1, endSeq: 6, hasOlder: false });
});

/** A seeded random source stream: chunked text, reasoning, interleaved tool lifecycles, plugins. */
function randomTimeline(seed: number, length: number): InMemoryAgentTimelineStore {
  let state = seed;
  const next = (n: number) => {
    state = (state * 1103515245 + 12345) % 2147483648;
    return Math.floor((state / 2147483648) * n);
  };
  const store = new InMemoryAgentTimelineStore();
  store.initialize("a", { epoch: "e" });
  const openCalls: string[] = [];
  let turn = 0;
  for (let i = 0; i < length; i++) {
    const turnId = `t${turn}`;
    const roll = next(10);
    if (roll === 0) {
      turn += 1;
      store.append("a", { type: "user_message", text: `q${i}` }, { turnId: `t${turn}` });
    } else if (roll <= 3) {
      store.append(
        "a",
        { type: "assistant_message", text: `a${i}`, messageId: `m${turn}-${next(2)}` },
        { turnId },
      );
    } else if (roll === 4) {
      store.append("a", { type: "reasoning", text: `r${i}` }, { turnId });
    } else if (roll <= 7 || openCalls.length === 0) {
      const callId = `c${i}`;
      openCalls.push(callId);
      store.append(
        "a",
        {
          type: "tool_call",
          callId,
          name: "shell",
          status: "running",
          error: null,
          detail: { type: "plain_text", label: "work" },
        },
        { turnId },
      );
    } else if (roll === 8) {
      const callId = openCalls.splice(next(openCalls.length), 1)[0]!;
      store.append(
        "a",
        {
          type: "tool_call",
          callId,
          name: "shell",
          status: next(2) ? "completed" : "failed",
          error: null,
          detail: { type: "plain_text", label: "done" },
        },
        // A tool update in a later turn does not merge: covers the identity re-index path.
        { turnId: next(5) === 0 ? `t${turn + 1}` : turnId },
      );
    } else {
      store.append("a", {
        type: "plugin",
        pluginId: "p",
        id: `x${next(4)}`,
        kind: "card",
        data: { i },
      } as never);
    }
  }
  return store;
}

describe("direct tail selection", () => {
  it("returns exactly the re-projected tail page for random histories", () => {
    for (let seed = 1; seed <= 60; seed++) {
      const store = randomTimeline(seed, 20 + seed * 7);
      const window = store.fetch("a", { limit: 1 }).window;
      for (const limit of [0, 1, 2, 3, 5, 10, 40, 200, 10_000]) {
        const page = selectProjectedTimelinePage({
          rows: store.getRows("a"),
          bounds: window,
          direction: "tail",
          limit,
        });
        const result = store.fetch("a", { direction: "tail", limit });
        expect({
          rows: result.rows,
          startSeq: result.startSeq,
          endSeq: result.endSeq,
          hasOlder: result.hasOlder,
          hasNewer: result.hasNewer,
        }).toEqual({
          rows: page.entries.map((entry) => Object.assign({ seq: entry.seqEnd }, entry)),
          startSeq: page.startSeq,
          endSeq: page.endSeq,
          hasOlder: page.hasOlder,
          hasNewer: page.hasNewer,
        });
        const stale = store.fetch("a", {
          direction: "before",
          cursor: { epoch: "old", seq: 3 },
          limit,
        });
        expect(stale).toMatchObject({ reset: true, rows: result.rows, startSeq: result.startSeq });
      }
    }
  });

  it("counts retained rows without copying them, the same count getItems gives", () => {
    for (let seed = 1; seed <= 20; seed++) {
      const store = randomTimeline(seed, 10 + seed * 13);
      expect(store.rowCount("a")).toBe(store.getItems("a").length);
    }
  });

  it("pages tail, then before, then after with no gaps or repeats in source coverage", () => {
    for (let seed = 1; seed <= 40; seed++) {
      const store = randomTimeline(seed, 150);
      const all = new Set<number>();
      for (const row of store.getRows("a"))
        for (const range of row.sourceSeqRanges)
          for (let s = range.startSeq; s <= range.endSeq; s++) all.add(s);
      const anchors = new Set<number>();
      let page = store.fetch("a", { direction: "tail", limit: 7 });
      for (const row of page.rows) anchors.add(row.seqStart);
      let guard = 0;
      while (page.hasOlder && guard++ < 200) {
        page = store.fetch("a", {
          direction: "before",
          cursor: { epoch: "e", seq: page.startSeq! },
          limit: 7,
        });
        for (const row of page.rows) anchors.add(row.seqStart);
      }
      // Every projected row reached once walking back from the tail.
      expect([...anchors].sort((x, y) => x - y)).toEqual(
        store.getRows("a").map((row) => row.seqStart),
      );
      // Walking forward from the start covers every source seq up to the head.
      let cursor = 0;
      const covered = new Set<number>();
      guard = 0;
      for (;;) {
        const after = store.fetch("a", {
          direction: "after",
          cursor: { epoch: "e", seq: cursor },
          limit: 5,
        });
        if (after.endSeq === null || guard++ > 500) break;
        for (let s = cursor + 1; s <= after.endSeq; s++) covered.add(s);
        cursor = after.endSeq;
        if (!after.hasNewer) break;
      }
      expect(cursor).toBe(store.fetch("a").window.maxSeq);
      for (const s of all) expect(covered.has(s)).toBe(true);
    }
  });
});
