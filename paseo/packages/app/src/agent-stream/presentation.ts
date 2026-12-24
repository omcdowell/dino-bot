import type { AssistantMessageItem, StreamItem, UserMessageItem } from "@/types/stream";
import type { TimelineItemTransform } from "@/plugins/timeline/model";
import { projectPluginTimelineItems } from "@/plugins/timeline/projection";
import {
  hasLinkReferenceRole,
  placeLinkReferenceDefinitions,
  splitMarkdownBlockParts,
  type MarkdownBlockPart,
} from "@/utils/split-markdown-blocks";
import {
  prepareToolCallHistory,
  projectToolCallDetailLevel,
  type PreparedToolCallHistory,
  type ToolCallDetailLevel,
} from "@/tool-calls/detail-level/projection";

interface PresentationInput {
  tail: StreamItem[];
  head: StreamItem[];
  transform: TimelineItemTransform | undefined;
  level: ToolCallDetailLevel;
  isTurnActive: boolean;
}

/** How a message was last split: its blocks and the row each shows. */
interface MessageSplit {
  /** Starts are offsets into the message text. */
  parts: MarkdownBlockPart[];
  /** Indexes of the parts with `hasLinkReferenceRole`: the only ones placement reads. */
  candidates: number[];
  /** Placement's texts for these parts. */
  placed: Map<number, string>;
  /** By block index. A last block that renders nothing has no row. */
  rows: AssistantMessageItem[];
  /** The index of the row holding the trailing blank lines. */
  lastRow: number;
}

function retainItems(previous: StreamItem[], next: StreamItem[]): StreamItem[] {
  return previous.length === next.length && previous.every((item, index) => item === next[index])
    ? previous
    : next;
}

/**
 * The source message a display row belongs to. Every assistant message is split into
 * Markdown blocks, so an assistant row id never equals its message id, and a plugin's
 * card stands in for the message it was made from; anything that
 * addresses a message — find, scroll-to-message, history reveal — asks for this.
 */
export function getStreamItemMessageId(item: StreamItem): string {
  if (item.kind === "plugin") return item.sourceItemId ?? item.id;
  return item.kind === "assistant_message" ? (item.blockGroupId ?? item.id) : item.id;
}

/**
 * A block is reusable only when it still stands for the same source state. Text and
 * turn are what the reader sees; cursor and timestamp are what the timeline reads back
 * through the row — a reused block carrying a pre-canonical cursor reports a stale
 * reading position and weakens fork-boundary resolution.
 */
function isReusableBlock(block: AssistantMessageItem, source: AssistantMessageItem, id: string) {
  return block.id === id && isSameSourceState(block, source);
}

function isSameSourceState(a: AssistantMessageItem, b: AssistantMessageItem) {
  return (
    a.turnId === b.turnId &&
    a.timestamp.getTime() === b.timestamp.getTime() &&
    a.timelineCursor?.epoch === b.timelineCursor?.epoch &&
    a.timelineCursor?.seq === b.timelineCursor?.seq
  );
}

/**
 * What `/\n\s*$/` matches: the trailing whitespace from its first line break on. Scans
 * back from the end instead of trying every line break of a long message.
 */
function trailingBlankLines(text: string): string {
  let start = text.length;
  while (start > 0 && /\s/.test(text[start - 1]!)) start -= 1;
  const lineBreak = text.indexOf("\n", start);
  return lineBreak === -1 ? "" : text.slice(lineBreak);
}

/**
 * How many of the previous split's parts stay settled when `text` arrives. Only an append
 * keeps any: canonical text replacements are parsed afresh instead of joining fragments.
 */
function settledPartCount(
  previousSource: AssistantMessageItem | undefined,
  previous: MessageSplit,
  text: string,
): number {
  if (!previousSource || !text.startsWith(previousSource.text)) return 0;
  // Parse only from the growing last block on append, as the old live reducer did.
  const count = previous.parts.length;
  // A block that starts on the unfinished last line can still turn out to continue the
  // block before it: after `1. one` and a blank line, `2` is a paragraph until the `.`
  // arrives and makes it the list's next item.
  const lastLineStart = previousSource.text.lastIndexOf("\n") + 1;
  const mayContinue =
    count >= 2 &&
    previous.parts[count - 1]!.start >= lastLineStart &&
    /^\s*\d+$/.test(previousSource.text.slice(lastLineStart));
  return Math.max(0, count - (mayContinue ? 2 : 1));
}

/** The settled parts, then `text` split again from the first part that is not settled. */
function splitFrom(text: string, previous: MessageSplit | undefined, settled: number) {
  const from = previous && settled > 0 ? previous.parts[settled]!.start : 0;
  const parts = previous ? previous.parts.slice(0, settled) : [];
  // Placement reads only the parts with a reference role. When no unsettled part had or
  // has one, it reads the same parts as last time and gives the same texts.
  const candidates = previous ? previous.candidates.filter((index) => index < settled) : [];
  let samePlacement = previous !== undefined && candidates.length === previous.candidates.length;
  for (const part of splitMarkdownBlockParts(text.slice(from))) {
    // Offsets into the message text, not into the slice that was split.
    part.start += from;
    for (const chunk of part.definitions) chunk.start += from;
    if (hasLinkReferenceRole(part)) {
      samePlacement = false;
      candidates.push(parts.length);
    }
    parts.push(part);
  }
  const placed =
    previous && samePlacement ? previous.placed : placeLinkReferenceDefinitions(parts, candidates);
  return { parts, candidates, placed, samePlacement };
}

/** Source messages reach plugins before any Markdown splitting or Overview grouping. */
export function createStreamPresentation() {
  const userMessageCache = new WeakMap<UserMessageItem, UserMessageItem>();

  function presentUserMessage(item: UserMessageItem): UserMessageItem {
    const cached = userMessageCache.get(item);
    if (cached) return cached;

    // Recognize the complete voice envelope, including older messages without the
    // instruction suffix. Leave quoted examples and unrelated XML untouched.
    const spokenInput =
      /^\s*<spoken-input>([\s\S]*?)<\/spoken-input>(?:\s*<instruction>This message was spoken by the user\.[\s\S]*?<\/instruction>)?\s*$/.exec(
        item.text,
      );
    const projected = spokenInput ? { ...item, text: spokenInput[1].trim() } : item;
    userMessageCache.set(item, projected);
    return projected;
  }

  const blocksBySource = new WeakMap<AssistantMessageItem, AssistantMessageItem[]>();
  const splitsBySource = new WeakMap<AssistantMessageItem, MessageSplit>();
  let liveSources = new Map<string, AssistantMessageItem>();
  let historySource: StreamItem[] | undefined;
  let historyTransform: TimelineItemTransform | undefined;
  let historyRows: StreamItem[] = [];
  let displayTail: StreamItem[] = [];
  let displayHistory: StreamItem[] | undefined;
  let promotedRows: StreamItem[] = [];
  let preparedTail: StreamItem[] | undefined;
  let preparedLevel: ToolCallDetailLevel | undefined;
  let preparedHistory: PreparedToolCallHistory | null = null;

  /**
   * One display row per Markdown block, and each block renders on its own. A block that
   * references a link defined in another block gets that definition placed in front of it
   * (`placeLinkReferenceDefinitions`), so a reference resolves as in the whole message.
   * A streamed message re-splits only from its growing last block; the blocks before it
   * are settled, but a definition that arrives late re-renders the settled blocks that
   * use it, and no others.
   */
  function nativeBlocks(item: StreamItem): StreamItem[] {
    if (item.kind === "user_message") return [presentUserMessage(item)];
    if (item.kind !== "assistant_message") return [item];
    const cached = blocksBySource.get(item);
    if (cached) return cached;
    const previousSource = liveSources.get(item.id);
    const previous = previousSource && splitsBySource.get(previousSource);
    const settled = previous ? settledPartCount(previousSource, previous, item.text) : 0;
    const split = splitFrom(item.text, previous, settled);
    const { parts, placed, samePlacement } = split;
    const textAt = (index: number) => placed.get(index) ?? parts[index]?.text ?? "";
    // Only the last block can be made of nothing but definitions (leading ones fold into
    // the block below). When they all moved to the blocks using them, it renders nothing
    // and gets no row. Whitespace-only text has no block, and a message still owns a row.
    const dropsLast = parts.length > 1 && textAt(parts.length - 1) === "";
    const rowCount = Math.max(1, parts.length - (dropsLast ? 1 : 0));
    const lastRow = rowCount - 1;
    const trailing = trailingBlankLines(item.text);

    const build = (index: number) => {
      const text = textAt(index) + (index === lastRow ? trailing : "");
      const existing = previous?.rows[index];
      const id = `${item.id}:block:${index}`;
      if (existing && existing.text === text && isReusableBlock(existing, item, id)) {
        return existing;
      }
      return { ...item, id, blockGroupId: item.id, blockIndex: index, text };
    };
    // Settled blocks keep their rows. Only the growing blocks, the blocks placement may
    // have changed and the row that held the trailing blank lines are built again.
    const keepsRows = previous && settled > 0 && isSameSourceState(previousSource!, item);
    const rows = keepsRows ? previous.rows.slice(0, settled) : [];
    if (keepsRows) {
      if (!samePlacement) {
        for (const index of split.candidates) if (index < settled) rows[index] = build(index);
      }
      if (previous.lastRow < settled) rows[previous.lastRow] = build(previous.lastRow);
    }
    for (let index = rows.length; index < rowCount; index += 1) rows.push(build(index));
    splitsBySource.set(item, { ...split, rows, lastRow });
    blocksBySource.set(item, rows);
    return rows;
  }

  return (input: PresentationInput) => {
    // Retained history is not reprojected or regrouped on each live text update.
    if (historySource !== input.tail || historyTransform !== input.transform) {
      // One rendering path: history splits the same way the live head does, and
      // `blocksBySource` keeps both the live block identities and the split cost
      // from being paid again when only the tail's array identity changed.
      historyRows = projectPluginTimelineItems(input.tail, input.transform).flatMap<StreamItem>(
        nativeBlocks,
      );
      historySource = input.tail;
      historyTransform = input.transform;
    }
    const head: StreamItem[] = [];
    const promoted: StreamItem[] = [];
    const nextLiveSources = new Map<string, AssistantMessageItem>();
    for (const item of projectPluginTimelineItems(input.head, input.transform, "streaming")) {
      const blocks = nativeBlocks(item);
      if (item.kind === "assistant_message") nextLiveSources.set(item.id, item);
      if (item.kind === "assistant_message" && blocks.length > 1) {
        promoted.push(...blocks.slice(0, -1));
        head.push(blocks[blocks.length - 1]!);
      } else {
        head.push(...blocks);
      }
    }
    liveSources = nextLiveSources;
    const nextPromoted = retainItems(promotedRows, promoted);
    if (displayHistory !== historyRows || nextPromoted !== promotedRows) {
      displayTail = historyRows;
      if (nextPromoted.length > 0) displayTail = [...historyRows, ...nextPromoted];
      displayHistory = historyRows;
      promotedRows = nextPromoted;
    }
    if (preparedTail !== displayTail || preparedLevel !== input.level) {
      preparedHistory = prepareToolCallHistory(input.level, displayTail);
      preparedTail = displayTail;
      preparedLevel = input.level;
    }
    return projectToolCallDetailLevel({
      level: input.level,
      tail: displayTail,
      head,
      preparedHistory,
      isTurnActive: input.isTurnActive,
    });
  };
}
