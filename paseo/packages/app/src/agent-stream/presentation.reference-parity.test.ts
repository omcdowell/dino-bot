import { describe, expect, it } from "vitest";
import type { AssistantMessageItem } from "@/types/stream";
import { makeLongMarkdownAnswer } from "@/utils/__fixtures__/markdown/long-answer";
import { createStreamPresentation } from "./presentation";

// A streamed reply must end up as the rows the same reply shows when it arrives whole,
// however the stream cut it. The blocks before the growing one are settled while the reply
// streams, so a link reference definition that arrives after the paragraph using it, or a
// loose list item that is a paragraph (`2`) until its next character (`2.`), is where the
// two used to differ.
// Chunk boundaries are fixed or seeded, never timing.

const SMALL = [
  "See [the guide][guide] and [the spec].",
  "[guide]: https://example.com/guide",
  "- item a\n- item b\n\n  continued\n  - nested",
  "[the spec]: https://example.com/spec\n[unused]: https://example.com/unused",
  "A [Guide] shortcut, then a fence:",
  "```ts\nconst a = 1;\n\nconst b = [a][guide];\n```",
  "1. one\n\n2. two\n\n> quoted",
].join("\n\n");

interface Row {
  id: string;
  text: string;
}

function rowsOf(present: ReturnType<typeof createStreamPresentation>, text: string): Row[] {
  const message: AssistantMessageItem = {
    kind: "assistant_message",
    id: "a-T1-0",
    text,
    timestamp: new Date(0),
  };
  const output = present({
    tail: [],
    head: [message],
    transform: undefined,
    level: "overview",
    isTurnActive: true,
  });
  return [...output.tail, ...output.head].flatMap((item) =>
    item.kind === "assistant_message" ? [{ id: item.id, text: item.text }] : [],
  );
}

/** The rows after streaming `text` cut at `cuts` (offsets, ascending). */
function streamed(text: string, cuts: number[]): Row[] {
  const present = createStreamPresentation();
  for (const cut of cuts) rowsOf(present, text.slice(0, cut));
  return rowsOf(present, text);
}

function whole(text: string): Row[] {
  return rowsOf(createStreamPresentation(), text);
}

function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4_294_967_296;
  };
}

/** Cuts a stream might make: chunks of 1 to 40 characters, seeded. */
function seededCuts(seed: number, length: number): number[] {
  const random = mulberry32(seed);
  const cuts: number[] = [];
  for (let at = 1 + Math.floor(random() * 40); at < length; at += 1 + Math.floor(random() * 40)) {
    cuts.push(at);
  }
  return cuts;
}

describe("a streamed reply renders as the same reply arriving whole", () => {
  const expected = whole(SMALL);

  it("places each definition in front of the blocks that use it", () => {
    expect(expected.map((row) => row.text)).toEqual([
      "[guide]: https://example.com/guide\n\n[the spec]: https://example.com/spec\n[unused]: https://example.com/unused\n\nSee [the guide][guide] and [the spec].",
      "- item a\n- item b\n\n  continued\n  - nested",
      "[guide]: https://example.com/guide\n\nA [Guide] shortcut, then a fence:",
      "[guide]: https://example.com/guide\n\n```ts\nconst a = 1;\n\nconst b = [a][guide];\n```",
      "1. one\n\n2. two",
      "> quoted",
    ]);
  });

  it("one character at a time", () => {
    const cuts = Array.from({ length: SMALL.length - 1 }, (_, index) => index + 1);
    expect(streamed(SMALL, cuts)).toEqual(expected);
  });

  it("cut once, at every boundary", () => {
    for (let cut = 1; cut < SMALL.length; cut += 1) {
      expect(streamed(SMALL, [cut]), `cut at ${cut}`).toEqual(expected);
    }
  });

  it("the 500-paragraph answer, in 50 seeded splittings", { timeout: 120_000 }, () => {
    const answer = makeLongMarkdownAnswer(500);
    const answerWhole = whole(answer);
    for (let seed = 1; seed <= 50; seed += 1) {
      expect(streamed(answer, seededCuts(seed, answer.length)), `seed ${seed}`).toEqual(
        answerWhole,
      );
    }
  });
});
