import { describe, expect, it } from "vitest";
import type { AgentStreamEventPayload } from "@getpaseo/protocol/messages";
import { hydrateStreamState, reduceStreamUpdate, type StreamItem } from "./stream";

// hydrateStreamState builds its array in place. These checks hold it to the immutable reducer it
// replaces: fold reduceStreamUpdate over the same events (every step copies), then settle the
// thoughts the way hydration does (turn_completed only finalizes thoughts).

type HydrationEvent = Parameters<typeof hydrateStreamState>[0][number];
type HydrationOptions = NonNullable<Parameters<typeof hydrateStreamState>[1]>;

function referenceHydrate(events: HydrationEvent[], options?: HydrationOptions): StreamItem[] {
  let state: StreamItem[] = [];
  for (const { event, timestamp, timelineCursor } of events) {
    state = reduceStreamUpdate(state, event, timestamp, { ...options, timelineCursor });
  }
  return reduceStreamUpdate(state, { type: "turn_completed", provider: "claude" }, new Date(0));
}

function rng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}

function makeEvents(seed: number, count: number): HydrationEvent[] {
  const random = rng(seed);
  const pick = <T>(values: readonly T[]): T => values[Math.floor(random() * values.length)] as T;
  const events: HydrationEvent[] = [];
  const turnIds = [undefined, "turn-a", "turn-b", "turn-c"];
  const callIds = ["call-1", "call-2", "call-3", "call-4"];
  for (let index = 0; index < count; index += 1) {
    const provider = pick(["claude", "codex"] as const);
    const turnId = pick(turnIds);
    const roll = random();
    let event: AgentStreamEventPayload;
    if (roll < 0.25) {
      event = {
        type: "timeline",
        provider,
        ...(turnId ? { turnId } : {}),
        item: {
          type: "assistant_message",
          text: pick(["Hello ", "world. ", "  ", "\n\n", "Next part "]),
          ...(random() < 0.5 ? { messageId: pick(["m-1", "m-2", "m-3"]) } : {}),
        },
      };
    } else if (roll < 0.4) {
      event = {
        type: "timeline",
        provider,
        ...(turnId ? { turnId } : {}),
        item: { type: "reasoning", text: pick(["Thinking ", "more ", " "]) },
      };
    } else if (roll < 0.55) {
      const status = pick(["running", "completed", "failed", "canceled"] as const);
      const call = {
        type: "tool_call" as const,
        callId: pick(callIds),
        name: pick(["read", "shell", "edit"]),
        detail: { type: "read" as const, filePath: `/src/${pick(["a", "b"])}.ts` },
      };
      event = {
        type: "timeline",
        provider,
        ...(turnId ? { turnId } : {}),
        item:
          status === "failed"
            ? { ...call, status, error: { message: "boom" } }
            : { ...call, status, error: null },
      };
    } else if (roll < 0.67) {
      const variant = random();
      event = {
        type: "timeline",
        provider,
        ...(turnId ? { turnId } : {}),
        item: {
          type: "user_message",
          text: pick(["Do the thing", "Again", ""]),
          ...(variant < 0.4 ? { messageId: pick(["u-1", "u-2", "u-3"]) } : {}),
          ...(variant > 0.6 ? { clientMessageId: pick(["c-1", "c-2"]) } : {}),
        },
      };
    } else if (roll < 0.72) {
      event = {
        type: "timeline",
        provider,
        item: {
          type: "todo",
          items: [
            { text: "one", completed: random() < 0.5 },
            { text: "two", completed: random() < 0.5 },
          ],
        },
      };
    } else if (roll < 0.76) {
      event = {
        type: "timeline",
        provider,
        item: { type: "error", message: pick(["bad", "worse"]) },
      };
    } else if (roll < 0.8) {
      event = {
        type: "timeline",
        provider,
        item: { type: "notification", level: "info", message: pick(["note", "fyi"]) },
      };
    } else if (roll < 0.85) {
      event = {
        type: "timeline",
        provider,
        item: { type: "compaction", status: pick(["loading", "completed"] as const) },
      };
    } else if (roll < 0.9) {
      event = {
        type: "timeline",
        provider,
        item: {
          type: "plugin",
          id: pick(["p-1", "p-2"]),
          pluginId: "plugin-x",
          kind: "review",
          version: 1,
          data: { n: index },
        },
      };
    } else {
      event = pick([
        { type: "turn_started", provider },
        { type: "turn_completed", provider },
        { type: "turn_canceled", provider, reason: "stop" },
      ] as AgentStreamEventPayload[]);
    }
    events.push({
      event,
      timestamp: new Date(Date.UTC(2026, 0, 1) + Math.floor(index / 3) * 1000),
      ...(random() < 0.7 ? { timelineCursor: { epoch: "e", seq: index + 1 } } : {}),
    });
  }
  return events;
}

describe("hydrateStreamState in place", () => {
  it("equals the immutable reducer fold over 400 random event sequences", () => {
    for (let seed = 1; seed <= 400; seed += 1) {
      const events = makeEvents(seed, 20 + (seed % 120));
      const options: HydrationOptions =
        seed % 3 === 0
          ? {
              source: "canonical",
              reservedItemIds: new Set(["m-1"]),
              openReplyIds: new Set(["m-2"]),
            }
          : {};
      expect(hydrateStreamState(events, options), `seed ${seed}`).toEqual(
        referenceHydrate(events, options),
      );
    }
  });

  it("leaves the input events alone and returns an array later reducers do not write into", () => {
    const events = makeEvents(7, 150);
    const before = structuredClone(events);
    const hydrated = hydrateStreamState(events);
    expect(events).toEqual(before);
    const snapshot = [...hydrated];
    const next = reduceStreamUpdate(
      hydrated,
      { type: "timeline", provider: "claude", item: { type: "assistant_message", text: "more" } },
      new Date(Date.UTC(2026, 1, 1)),
    );
    expect(next).not.toBe(hydrated);
    expect(hydrated).toEqual(snapshot);
  });
});
