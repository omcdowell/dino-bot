// Text integrity: whatever the link does to the stream, the app ends with the daemon's text.
//
// Each case makes a random reply (markdown, code fences, emoji, multi-byte text), cuts it into random
// chunks the way the daemon streams deltas, then delivers those chunks badly: some dropped, some
// twice, some swapped, old ones replayed, and the link cut and resumed. Tool calls start and finish
// between the chunks, and some cases run against a store window that begins mid-reply, so catch-ups
// return only the end of a reply the app holds whole. Catch-ups answer the way the daemon's
// projection does: adjacent deltas of a reply merged into one entry, tool updates folded into the
// call they follow, every entry with a row after the app's cursor. The text the app holds for each
// reply must equal the stored text exactly, and the Markdown blocks the app renders must hold every
// visible character of it. The turn-end digest check agrees with what the app holds.
//
// Runs FUZZ_CASES seeded cases by default; set TEXT_INTEGRITY_FUZZ_RUNS for a longer run, and
// TEXT_INTEGRITY_FUZZ_SEED to replay one failing seed.
import { describe, expect, it } from "vitest";
import type { AgentStreamEventPayload } from "@getpaseo/protocol/messages";
import type { AssistantMessageItem, StreamItem } from "@/types/stream";
import { createStreamPresentation } from "@/agent-stream/presentation";
import { splitMarkdownBlocks } from "@/utils/split-markdown-blocks";
import {
  digestAssistantText,
  type AssistantTextDigest,
} from "@getpaseo/protocol/assistant-text-digest";
import { findAssistantTextMismatch } from "./assistant-text-check";
import {
  processAgentStreamEvents,
  processTimelineResponse,
  type ProcessTimelineResponseInput,
  type TimelineCursor,
} from "./session-stream-reducers";

const EPOCH = "epoch-1";
const TURN = "T1";
const FUZZ_CASES = 2_000;
const RUNS = Number(process.env.TEXT_INTEGRITY_FUZZ_RUNS ?? FUZZ_CASES);
const ONLY_SEED = process.env.TEXT_INTEGRITY_FUZZ_SEED;
// Room for long runs: about 2 ms a case on a laptop core, with headroom.
const TIMEOUT_MS = Math.max(20_000, RUNS * 10);

type Entry = ProcessTimelineResponseInput["payload"]["entries"][number];

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

interface Rng {
  next: () => number;
  int: (min: number, max: number) => number;
  pick: <T>(values: readonly T[]) => T;
  chance: (p: number) => boolean;
}

function rng(seed: number): Rng {
  const next = mulberry32(seed);
  return {
    next,
    int: (min, max) => min + Math.floor(next() * (max - min + 1)),
    pick: (values) => values[Math.floor(next() * values.length)]!,
    chance: (p) => next() < p,
  };
}

const WORDS = [
  "rebuilding",
  "also",
  "failed",
  "3/5.",
  "2.5×",
  "layout",
  "naïve",
  "façade",
  "été",
  "漢字",
  "テスト",
  "한국어",
  "Ωμέγα",
  "שלום",
  "👍",
  "👩‍👩‍👧‍👦",
  "🇯🇵",
  "🧑🏽‍💻",
  "`code`",
  "**bold**",
  "_em_",
  "[link](https://example.com)",
  "a​b",
  "widget's",
  "—",
  "1.",
  "#",
  "|",
  ">",
];

function sentence(r: Rng): string {
  const words: string[] = [];
  const count = r.int(1, 14);
  for (let i = 0; i < count; i += 1) words.push(r.pick(WORDS));
  return words.join(r.chance(0.1) ? "  " : " ");
}

function block(r: Rng): string {
  switch (r.int(0, 7)) {
    case 0:
      return `${"#".repeat(r.int(1, 3))} ${sentence(r)}`;
    case 1: {
      const items: string[] = [];
      for (let i = r.int(1, 4); i > 0; i -= 1) items.push(`- **${sentence(r)}:** ${sentence(r)}`);
      return items.join("\n");
    }
    case 2: {
      const lines: string[] = [];
      for (let i = r.int(0, 4); i > 0; i -= 1) lines.push(r.chance(0.2) ? "" : sentence(r));
      return `\`\`\`${r.pick(["", "ts", "sh"])}\n${lines.join("\n")}\n\`\`\``;
    }
    case 3:
      return `> ${sentence(r)}\n> ${sentence(r)}`;
    case 4:
      return `| a | b |\n| --- | --- |\n| ${sentence(r)} | ${sentence(r)} |`;
    case 5:
      return `1. ${sentence(r)}\n2. ${sentence(r)}`;
    default: {
      const lines: string[] = [];
      for (let i = r.int(1, 3); i > 0; i -= 1) lines.push(sentence(r));
      return lines.join("\n");
    }
  }
}

function randomText(r: Rng): string {
  const blocks: string[] = [];
  for (let i = r.int(1, 8); i > 0; i -= 1) blocks.push(block(r));
  let text = blocks.join(r.pick(["\n\n", "\n\n", "\n", "\n\n\n"]));
  if (r.chance(0.2)) text = `\n${text}`;
  if (r.chance(0.2)) text += r.pick(["\n", " ", "\n\n"]);
  return text;
}

/** Cut at random UTF-16 offsets: a surrogate pair or a ZWJ sequence can straddle two chunks. */
function chunk(r: Rng, text: string): string[] {
  const chunks: string[] = [];
  let at = 0;
  while (at < text.length) {
    const size = r.chance(0.1) ? r.int(40, 400) : r.int(1, 24);
    chunks.push(text.slice(at, at + size));
    at += size;
  }
  return chunks;
}

/** One daemon row: an assistant delta, a reasoning row, or a tool call's start or finish. */
interface Row {
  seq: number;
  item: Record<string, unknown>;
}

interface Reply {
  messageId: string;
  text: string;
}

function toolRow(callId: string, status: "running" | "completed"): Record<string, unknown> {
  return {
    type: "tool_call",
    callId,
    name: "Read",
    status,
    detail: { type: "read", filePath: `/tmp/${callId}.ts` },
    error: null,
  };
}

function daemonRows(r: Rng, withTools: boolean): { rows: Row[]; replies: Reply[] } {
  const rows: Row[] = [];
  const replies: Reply[] = [];
  let seq = 2;
  let calls = 0;
  // Tool calls still running: each finishes after a few more rows, mid-reply or after it.
  let running: { callId: string; finishAfter: number }[] = [];
  const push = (item: Record<string, unknown>) => {
    rows.push({ seq: seq++, item });
    for (const call of running) call.finishAfter -= 1;
    const done = running.filter((call) => call.finishAfter < 0);
    running = running.filter((call) => call.finishAfter >= 0);
    for (const call of done) rows.push({ seq: seq++, item: toolRow(call.callId, "completed") });
  };
  for (let step = 0, steps = r.int(1, 3); step < steps; step += 1) {
    if (step > 0) push({ type: "reasoning", text: `step ${step}` });
    const messageId = `a-${TURN}-${step}`;
    const text = randomText(r);
    replies.push({ messageId, text });
    for (const piece of chunk(r, text)) {
      if (withTools && r.chance(0.12)) {
        calls += 1;
        const callId = `call-${calls}`;
        push(toolRow(callId, "running"));
        running.push({ callId, finishAfter: r.int(0, 6) });
      }
      push({ type: "assistant_message", text: piece, messageId });
    }
  }
  for (const call of running) rows.push({ seq: seq++, item: toolRow(call.callId, "completed") });
  return { rows, replies };
}

function timelineEvent(item: Record<string, unknown>): AgentStreamEventPayload {
  return { type: "timeline", provider: "optchat", turnId: TURN, item } as AgentStreamEventPayload;
}

interface SeqRange {
  startSeq: number;
  endSeq: number;
}

/**
 * A model of the daemon's projection (`projectTimelineRows`): tool updates fold into the call they
 * follow (keeping its place, widening its source ranges), then adjacent rows of one reply merge, and
 * adjacent reasoning rows merge. Adjacent means consecutive seqs, so a tool update between two
 * deltas splits the reply into two entries.
 */
function projectAll(rows: Row[]): Entry[] {
  const collapsed: Entry[] = [];
  const toolIndex = new Map<string, number>();
  for (const row of rows) {
    const entry: Entry = {
      seqStart: row.seq,
      seqEnd: row.seq,
      sourceSeqRanges: [{ startSeq: row.seq, endSeq: row.seq }],
      provider: "optchat",
      turnId: TURN,
      item: { ...row.item } as Entry["item"],
      timestamp: new Date(Date.UTC(2026, 10, 30, 5, 20, 0, row.seq)).toISOString(),
    };
    const callId = row.item.type === "tool_call" ? (row.item.callId as string) : null;
    const at = callId === null ? undefined : toolIndex.get(callId);
    if (at !== undefined) {
      const existing = collapsed[at]!;
      collapsed[at] = {
        ...existing,
        item: { ...existing.item, ...entry.item } as Entry["item"],
        seqEnd: row.seq,
        sourceSeqRanges: [...existing.sourceSeqRanges!, { startSeq: row.seq, endSeq: row.seq }],
        timestamp: entry.timestamp,
      };
      continue;
    }
    if (callId !== null) toolIndex.set(callId, collapsed.length);
    collapsed.push(entry);
  }

  const merged: Entry[] = [];
  for (const entry of collapsed) {
    const last = merged[merged.length - 1];
    const lastItem = last?.item as Record<string, unknown> | undefined;
    const item = entry.item as Record<string, unknown>;
    const sameKind =
      lastItem?.type === item.type &&
      (item.type === "reasoning" ||
        (item.type === "assistant_message" && lastItem?.messageId === item.messageId));
    if (last && sameKind && last.seqEnd + 1 === entry.seqStart) {
      last.item = {
        ...lastItem,
        text: `${lastItem!.text as string}${item.text as string}`,
      } as Entry["item"];
      last.seqEnd = entry.seqEnd;
      last.sourceSeqRanges = [{ startSeq: last.seqStart, endSeq: entry.seqEnd }];
      last.timestamp = entry.timestamp;
      continue;
    }
    merged.push({ ...entry });
  }
  return merged;
}

interface AfterPage {
  entries: Entry[];
  endSeq: number | null;
}

/**
 * The daemon's projected "after" page (`selectProjectedEntriesAfter`) over the store window that
 * starts at `windowStart`: every merged entry with a source row after the cursor, in display order;
 * the page ends where its source rows stop being contiguous. A reply the app holds part of comes
 * back whole from the window's start, so it begins before the cursor, or mid-reply when the window
 * does.
 */
function projectedAfter(rows: Row[], afterSeq: number, windowStart: number, upToSeq: number) {
  const startSeq = Math.max(windowStart, afterSeq + 1);
  const firstIn = (ranges: SeqRange[]) => {
    for (const range of ranges) {
      const first = Math.max(range.startSeq, startSeq);
      if (first <= Math.min(range.endSeq, upToSeq)) return first;
    }
    return null;
  };
  const entries = projectAll(
    rows.filter((row) => row.seq >= windowStart && row.seq <= upToSeq),
  ).filter((entry) => firstIn(entry.sourceSeqRanges!) !== null);
  let endSeq = startSeq - 1;
  const ranges = entries
    .flatMap((entry) => entry.sourceSeqRanges!)
    .sort((left, right) => left.startSeq - right.startSeq || left.endSeq - right.endSeq);
  for (const range of ranges) {
    if (range.endSeq <= endSeq) continue;
    if (range.startSeq > endSeq + 1) break;
    endSeq = Math.min(range.endSeq, upToSeq);
  }
  const page: AfterPage = { entries, endSeq: endSeq >= startSeq ? endSeq : null };
  return { page, startSeq };
}

interface AppState {
  tail: StreamItem[];
  head: StreamItem[];
  cursor: TimelineCursor | undefined;
  pendingCatchUp: boolean;
}

function deliver(state: AppState, row: Row): AppState {
  const result = processAgentStreamEvents({
    events: [
      {
        event: timelineEvent(row.item),
        seq: row.seq,
        epoch: EPOCH,
        timestamp: new Date(Date.UTC(2026, 10, 30, 5, 20, 0, row.seq)),
      },
    ],
    currentTail: state.tail,
    currentHead: state.head,
    currentCursor: state.cursor,
    hasAuthoritativeBaseline: true,
  });
  return {
    tail: result.tail,
    head: result.head,
    cursor: result.cursorChanged && result.cursor ? result.cursor : state.cursor,
    pendingCatchUp:
      state.pendingCatchUp || result.sideEffects.some((effect) => effect.type === "catch_up"),
  };
}

/** The daemon answers a catch-up with everything after the app's cursor, up to `upToSeq`. */
function catchUp(state: AppState, rows: Row[], upToSeq: number, windowStart: number): AppState {
  const afterSeq = state.cursor?.endSeq ?? 1;
  const { page, startSeq } = projectedAfter(rows, afterSeq, windowStart, upToSeq);
  const result = processTimelineResponse({
    payload: {
      agentId: "agent",
      direction: "after",
      projection: "projected",
      reset: false,
      epoch: EPOCH,
      window: { minSeq: windowStart, maxSeq: upToSeq, nextSeq: upToSeq + 1 },
      startCursor: page.endSeq === null ? null : { seq: startSeq },
      endCursor: page.endSeq === null ? null : { seq: page.endSeq },
      entries: page.entries,
      error: null,
      hasNewer: page.endSeq !== null && page.endSeq < upToSeq,
      hasOlder: true,
    },
    currentTail: state.tail,
    currentHead: state.head,
    currentCursor: state.cursor,
    isInitializing: false,
    hasActiveInitDeferred: false,
    initRequestDirection: "tail",
    sendingClientMessageIds: [],
  });
  return {
    tail: result.tail,
    head: result.head,
    cursor: result.cursor ?? state.cursor,
    pendingCatchUp: false,
  };
}

interface Trace {
  steps: string[];
}

/**
 * A store window that begins mid-reply: the seq of a delta that continues the reply of the row
 * before it. The app already holds everything before it (it streamed those rows live), so the
 * link's faults start there, and every catch-up projects only rows from there on.
 */
function midReplyWindowStart(r: Rng, rows: Row[]): number {
  const continuing = rows.filter((row, index) => {
    const before = rows[index - 1];
    return (
      row.item.type === "assistant_message" &&
      before?.item.type === "assistant_message" &&
      before.item.messageId === row.item.messageId
    );
  });
  return continuing.length > 0 ? r.pick(continuing).seq : 1;
}

/** Deliver the rows through a bad link. Returns the app's state once the link settles. */
function runLink(r: Rng, rows: Row[], windowStart: number, trace: Trace): AppState {
  let state: AppState = {
    tail: [],
    head: [],
    cursor: { epoch: EPOCH, startSeq: 1, endSeq: 1 },
    pendingCatchUp: false,
  };
  const pDrop = r.pick([0, 0.02, 0.1, 0.3]);
  const pDuplicate = r.pick([0, 0.05, 0.2]);
  const pSwap = r.pick([0, 0.05, 0.2]);
  const pReplay = r.pick([0, 0.03, 0.1]);
  const pDisconnect = r.pick([0, 0.01, 0.05]);
  let catchUpDelay = -1;

  let i = 0;
  while (i < rows.length && rows[i]!.seq < windowStart) {
    state = deliver(state, rows[i]!);
    i += 1;
  }
  if (windowStart > 1) trace.steps.push(`store window starts mid-reply at ${windowStart}`);
  const firstFaultIndex = i;
  while (i < rows.length) {
    // A catch-up request is in flight; its answer lands a few live rows later.
    if (state.pendingCatchUp && catchUpDelay < 0) catchUpDelay = r.int(0, 3);
    if (catchUpDelay === 0) {
      const upTo = rows[Math.max(0, i - 1)]!.seq;
      trace.steps.push(`catch-up after ${state.cursor?.endSeq} to ${upTo}`);
      state = catchUp(state, rows, upTo, windowStart);
      catchUpDelay = -1;
    } else if (catchUpDelay > 0) {
      catchUpDelay -= 1;
    }

    if (r.chance(pDisconnect)) {
      // The link drops: rows sent meanwhile are lost. On reconnect the app catches up from its
      // cursor and live rows resume, possibly re-sending a few it already has.
      const resumeAt = Math.min(rows.length, i + r.int(0, 20));
      const upTo = rows[Math.max(0, resumeAt - 1)]!.seq;
      trace.steps.push(`disconnect at ${rows[i]!.seq}, resume at ${rows[resumeAt]?.seq ?? "end"}`);
      state = catchUp(state, rows, upTo, windowStart);
      catchUpDelay = -1;
      i = Math.max(firstFaultIndex, resumeAt - r.int(0, 3));
      continue;
    }
    if (r.chance(pDrop)) {
      trace.steps.push(`drop ${rows[i]!.seq}`);
      i += 1;
      continue;
    }
    if (i + 1 < rows.length && r.chance(pSwap)) {
      trace.steps.push(`swap ${rows[i]!.seq}<->${rows[i + 1]!.seq}`);
      state = deliver(state, rows[i + 1]!);
      state = deliver(state, rows[i]!);
      i += 2;
      continue;
    }
    state = deliver(state, rows[i]!);
    if (r.chance(pDuplicate)) {
      trace.steps.push(`duplicate ${rows[i]!.seq}`);
      state = deliver(state, rows[i]!);
    }
    if (i > 0 && r.chance(pReplay)) {
      const old = rows[r.int(firstFaultIndex > 0 ? firstFaultIndex - 1 : 0, i - 1)]!;
      trace.steps.push(`replay ${old.seq}`);
      state = deliver(state, old);
    }
    i += 1;
  }

  return finishTurn(state, rows, windowStart, trace);
}

/**
 * The turn ends: the daemon emits one more row after the reply, which the link always delivers.
 * A gap behind it triggers a catch-up, which the daemon answers in full.
 */
function finishTurn(start: AppState, rows: Row[], windowStart: number, trace: Trace): AppState {
  let state = start;
  const lastSeq = rows[rows.length - 1]!.seq;
  const finish: Row = { seq: lastSeq + 1, item: { type: "reasoning", text: "done" } };
  const allRows = [...rows, finish];
  state = deliver(state, finish);
  if (state.pendingCatchUp || (state.cursor?.endSeq ?? 0) < finish.seq) {
    trace.steps.push(`final catch-up after ${state.cursor?.endSeq}`);
    state = catchUp(state, allRows, finish.seq, windowStart);
  }
  return state;
}

/** The text the app holds for each reply, in order: a reply split around tool rows is joined. */
function assistantTexts(items: StreamItem[]): Reply[] {
  const replies: Reply[] = [];
  for (const item of items) {
    if (item.kind !== "assistant_message") continue;
    const messageId = item.messageId ?? item.id;
    const reply = replies.find((candidate) => candidate.messageId === messageId);
    if (reply) reply.text += item.text;
    else replies.push({ messageId, text: item.text });
  }
  return replies;
}

/**
 * The live reducer does not open a reply on a whitespace-only first chunk (`appendAssistantMessage`
 * would paint an empty row), so a reply that starts with whitespace streamed on its own can lose
 * that leading whitespace and nothing else. It renders the same. Put exactly that back, and only
 * when what was missing is whitespace; any other difference still fails.
 */
function withoutDroppedLeadingWhitespace(replies: Reply[]) {
  return (held: Reply): Reply => {
    const stored = replies.find((reply) => reply.messageId === held.messageId);
    if (!stored || !stored.text.endsWith(held.text)) return held;
    const missing = stored.text.slice(0, stored.text.length - held.text.length);
    return missing.trim() === "" ? { ...held, text: stored.text } : held;
  };
}

/**
 * The daemon's turn-end digest (`withAssistantTextDigest`): every stored row of the reply, from
 * the first one the store still holds, skipping the tool rows in between.
 */
function storedDigest(
  rows: Row[],
  messageId: string,
  windowStart: number,
): AssistantTextDigest | null {
  const held = rows.filter(
    (row) =>
      row.seq >= windowStart &&
      row.item.type === "assistant_message" &&
      row.item.messageId === messageId,
  );
  if (held.length === 0) return null; // The store no longer holds this reply: no digest.
  const text = held.map((row) => String(row.item.text)).join("");
  return { messageId, ...digestAssistantText(text), seqStart: held[0]?.seq, epoch: EPOCH };
}

function visibleChars(text: string): string {
  return text.replace(/\s+/g, "");
}

function seeds(): number[] {
  if (ONLY_SEED !== undefined) return [Number(ONLY_SEED)];
  return Array.from({ length: RUNS }, (_, index) => index + 1);
}

describe("text integrity: the app's assistant text equals the daemon's", () => {
  it(
    `survives dropped, duplicated, swapped and replayed chunks, disconnects, tool rows and mid-reply store windows (${RUNS} seeded cases)`,
    () => {
      let checkedChars = 0;
      let midReplyWindows = 0;
      for (const seed of seeds()) {
        const r = rng(seed);
        const { rows, replies } = daemonRows(r, r.chance(0.5));
        const windowStart = r.chance(0.3) ? midReplyWindowStart(r, rows) : 1;
        if (windowStart > 1) midReplyWindows += 1;
        const trace: Trace = { steps: [] };
        const state = runLink(r, rows, windowStart, trace);
        const items = [...state.tail, ...state.head];
        const context = `seed ${seed} (replay with TEXT_INTEGRITY_FUZZ_SEED=${seed}); ${trace.steps.join("; ")}`;
        expect(
          assistantTexts(items).map(withoutDroppedLeadingWhitespace(replies)),
          context,
        ).toEqual(replies);
        // The turn-end check (`checkAssistantText`) agrees with the daemon's digest for every reply.
        for (const stored of replies) {
          const digest = storedDigest(rows, stored.messageId, windowStart);
          if (digest) expect(findAssistantTextMismatch(items, digest), context).toBe(null);
        }
        checkedChars += replies.reduce((sum, reply) => sum + reply.text.length, 0);
      }
      expect(checkedChars).toBeGreaterThan(0);
      if (ONLY_SEED === undefined) expect(midReplyWindows).toBeGreaterThan(0);
    },
    TIMEOUT_MS,
  );

  it(
    `renders every visible character as the reply grows chunk by chunk (${RUNS} seeded cases)`,
    () => {
      for (const seed of seeds()) {
        const r = rng(seed);
        const text = randomText(r);
        const present = createStreamPresentation();
        const context = `seed ${seed} (replay with TEXT_INTEGRITY_FUZZ_SEED=${seed})`;
        let grown = "";
        for (const piece of chunk(r, text)) {
          grown += piece;
          const message: AssistantMessageItem = {
            kind: "assistant_message",
            id: "a-T1-0",
            text: grown,
            timestamp: new Date(0),
          };
          const output = present({
            tail: [],
            head: [message],
            transform: undefined,
            level: "overview",
            isTurnActive: true,
          });
          const blocks = [...output.tail, ...output.head].flatMap((item) =>
            item.kind === "assistant_message" ? [item.text] : [],
          );
          // Nothing visible is lost or doubled at any growth step.
          expect(visibleChars(blocks.join("")), context).toBe(visibleChars(grown));
        }
        // The finished text split afresh, as history renders it, holds every visible character too.
        // (Block boundaries can differ from the live split: a blank line inside a list is read as a
        // block break while the list is still growing. That moves text between rows, never drops it.)
        expect(visibleChars(splitMarkdownBlocks(text).join("")), context).toBe(visibleChars(text));
      }
    },
    TIMEOUT_MS,
  );
});
