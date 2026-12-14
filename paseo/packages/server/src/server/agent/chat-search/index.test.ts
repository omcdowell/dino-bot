import { expect, it } from "vitest";
import type { AgentTimelineItem } from "@getpaseo/protocol/agent-types";
import {
  countMessageMatches,
  messageBlocks,
  renderedMayMatch,
  searchPattern,
  searchTimeline,
} from "./index.js";

function rows(items: AgentTimelineItem[]) {
  return items.map((item, index) => ({ item, seq: index + 1, timestamp: "2026-09-12T00:00:00Z" }));
}

it("returns source locations for formatted assistant text and literal user text", async () => {
  const result = await searchTimeline({
    rows: rows([
      { type: "user_message", text: "hello **world**" },
      { type: "assistant_message", text: "İ😀hello **world** and hello *world*" },
      {
        type: "assistant_message",
        text: "[hello &amp; world](https://example.com)",
        messageId: "separate",
      },
    ]),
    query: "hello world",
  });
  expect(result).toEqual({
    locations: [{ seq: 2, role: "assistant", count: 2 }],
    nextCursor: null,
  });
});

it("finds code and literal punctuation without searching tools, reasoning, or task state", async () => {
  const result = await searchTimeline({
    rows: rows([
      { type: "assistant_message", text: "```ts\nconst value = 'a.b';\n```" },
      { type: "reasoning", text: "a.b" },
      { type: "todo", items: [{ text: "a.b", completed: false }] },
      { type: "user_message", text: "axb" },
      { type: "user_message", text: "a.b" },
    ]),
    query: "a.b",
  });
  expect(result.locations).toEqual([
    { seq: 1, role: "assistant", count: 1 },
    { seq: 5, role: "user", count: 1 },
  ]);
});

it("bounds results and resumes without losing locations", async () => {
  const source = rows(
    Array.from({ length: 202 }, () => ({ type: "user_message", text: "target" })),
  );
  const first = await searchTimeline({ rows: source, query: "target" });
  expect(first.locations).toHaveLength(200);
  expect(first.nextCursor).toBe(200);
  const second = await searchTimeline({ rows: source, query: "target", cursor: first.nextCursor! });
  expect(second).toEqual({
    locations: [
      { seq: 201, role: "user", count: 1 },
      { seq: 202, role: "user", count: 1 },
    ],
    nextCursor: null,
  });
});

it("finds ordinary Markdown entities and line breaks without requiring identical parsers", async () => {
  const source = rows([{ type: "assistant_message", text: "hello &amp; **world**\nnext line" }]);
  expect((await searchTimeline({ rows: source, query: "hello & world" })).locations).toEqual([
    { seq: 1, role: "assistant", count: 1 },
  ]);
  expect((await searchTimeline({ rows: source, query: "world next" })).locations).toEqual([
    { seq: 1, role: "assistant", count: 1 },
  ]);
});

it("counts occurrences per rendered block rather than across block boundaries", async () => {
  const source = rows([
    { type: "assistant_message", text: "target one\n\ntarget two\n\n- target three\n- end target" },
    { type: "user_message", text: "TARGET target" },
  ]);
  expect((await searchTimeline({ rows: source, query: "target" })).locations).toEqual([
    { seq: 1, role: "assistant", count: 4 },
    { seq: 2, role: "user", count: 2 },
  ]);
  expect((await searchTimeline({ rows: source, query: "end target" })).locations).toEqual([
    { seq: 1, role: "assistant", count: 1 },
  ]);
  expect((await searchTimeline({ rows: source, query: "two target" })).locations).toEqual([]);
  // Rendered text never runs from the end of one block into the start of the next, so
  // neither does a match, however contiguous the Markdown source looks.
  expect((await searchTimeline({ rows: source, query: "one target" })).locations).toEqual([]);
});

// The raw-text prefilter may only skip messages whose rendered text has no match.
function renderedCount(text: string, query: string): number {
  const pattern = searchPattern(query);
  return messageBlocks("assistant", text).reduce(
    (sum, block) => sum + [...block.matchAll(pattern)].length,
    0,
  );
}

it("never skips a rendered match: fuzzed Markdown, code and punctuation queries", () => {
  const fragments = [
    "zebra",
    "zeb",
    "ra",
    "cross",
    "ing",
    "crossing",
    "Zebra",
    "ZEBRA",
    "na",
    "ïve",
    "naïve",
    "42",
    " ",
    "  ",
    "\n",
    "\n\n",
    "\t",
    "    ",
    "  \n",
    "\\\n",
    "**",
    "*",
    "_",
    "__",
    "~~",
    "`",
    "``",
    "```\n",
    "```ts\n",
    "~~~\n",
    "\\",
    "\\*",
    "[",
    "]",
    "](http://x)",
    "](x y)",
    "](a(b))",
    '](x "t")',
    "](<a b>)",
    "![",
    "[r]",
    "][r]",
    "\n[r]: http://r\n",
    "&amp;",
    "&#122;",
    "&#x7a;",
    "&lt;",
    "<",
    ">",
    "> ",
    "\n> ",
    "- ",
    "\n- ",
    "1. ",
    "# ",
    "\n## ",
    "|",
    "\n|---|---|\n",
    "<b>",
    "</b>",
    "<http://zebra.example>",
    "\n===\n",
    "\n---\n",
    "(",
    ")",
    ".",
    "-",
    "'",
  ];
  const queries = [
    "zebra",
    "zebra crossing",
    "zeb ra",
    "ZEBRA cross",
    "naïve",
    "na ïve",
    "ing zebra",
    "42",
    "zebra 42",
    "ra cross",
    "a",
    "e",
    "zebra_crossing",
    "zebra-crossing",
    "a.b",
    "(",
    "*zebra*",
    "&",
    "zebra & crossing",
    "`zebra`",
    "x y",
    "http",
    "b",
  ];
  let state = 99;
  const next = (n: number) => {
    state = (state * 1103515245 + 12345) % 2147483648;
    return Math.floor((state / 2147483648) * n);
  };
  let skipped = 0;
  for (let i = 0; i < 20_000; i++) {
    let text = "";
    for (let k = 4 + next(24); k > 0; k--) text += fragments[next(fragments.length)];
    const query = queries[next(queries.length)]!;
    const expected = renderedCount(text, query);
    if (expected > 0) expect(renderedMayMatch(text, searchPattern(query)), text).toBe(true);
    else if (!renderedMayMatch(text, searchPattern(query))) skipped += 1;
    expect(countMessageMatches("assistant", text, searchPattern(query))).toBe(expected);
  }
  // Links and images: rendered text runs across a link target, drops alt text, keeps a `](x)`
  // that is not a link.
  const linkFragments = [
    "zeb",
    "ra",
    "zebra",
    "a",
    "[",
    "]",
    "![",
    "](http://x)",
    "](zebra)",
    "](<a b>)",
    '](x "t")',
    "](a(b))",
    "(",
    ")",
    " ",
    "`",
    "*",
  ];
  for (let i = 0; i < 20_000; i++) {
    let text = "";
    for (let k = 3 + next(10); k > 0; k--) text += linkFragments[next(linkFragments.length)];
    for (const query of ["zebra", "zeb ra", "zebra a"]) {
      if (renderedCount(text, query) > 0)
        expect(renderedMayMatch(text, searchPattern(query)), text).toBe(true);
    }
  }
  expect(renderedMayMatch("zeb![a](http://x)ra", searchPattern("zebra"))).toBe(true);
  expect(renderedMayMatch("[zeb](<a b>)ra", searchPattern("zebra"))).toBe(true);
  expect(renderedMayMatch('[zeb](x "t")ra', searchPattern("zebra"))).toBe(true);
  expect(renderedMayMatch("x](zebra) and [b](http://x)", searchPattern("zebra"))).toBe(true);
  // One case per character the prefilter removes.
  for (const text of [
    "zebra *crossing*",
    "zebra _crossing_",
    "zebra ~~crossing~~",
    "zebra `crossing`",
    "zebra \\\ncrossing",
    "zebra <crossing@example.com>",
    "zebra [crossing]\n\n[crossing]: http://x",
    "[zeb]ra crossing\n\n[zeb]: http://x",
    "> zebra\n> crossing",
    "**zeb**ra crossing",
  ]) {
    expect(renderedCount(text, "zebra crossing"), text).toBe(1);
    expect(renderedMayMatch(text, searchPattern("zebra crossing")), text).toBe(true);
  }
  // The prefilter has to skip a real share of non-matching messages to be worth having.
  expect(skipped).toBeGreaterThan(1_000);
});

it("finds matches the prefilter has to look through: split words, quotes, code and link text", async () => {
  const source = rows([
    { type: "assistant_message", text: "a **zeb**ra crossing", messageId: "m1" },
    { type: "assistant_message", text: "> zebra\n> crossing", messageId: "m2" },
    { type: "assistant_message", text: "see [zeb](http://x)ra", messageId: "m3" },
    { type: "assistant_message", text: "```\nzebra\n  crossing\n```", messageId: "m4" },
    { type: "assistant_message", text: "z&#101;bra crossing", messageId: "m5" },
    { type: "assistant_message", text: "zebra\\\ncrossing", messageId: "m6" },
    { type: "assistant_message", text: "nothing here", messageId: "m7" },
  ]);
  expect((await searchTimeline({ rows: source, query: "zebra crossing" })).locations).toEqual([
    { seq: 1, role: "assistant", count: 1 },
    { seq: 2, role: "assistant", count: 1 },
    { seq: 4, role: "assistant", count: 1 },
    { seq: 5, role: "assistant", count: 1 },
    { seq: 6, role: "assistant", count: 1 },
  ]);
  expect((await searchTimeline({ rows: source, query: "zebra" })).locations).toHaveLength(6);
});
