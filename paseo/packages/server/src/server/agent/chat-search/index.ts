import MarkdownIt from "markdown-it";
import { providerSearchPattern } from "@getpaseo/plugin/server/provider";
import { setImmediate } from "node:timers/promises";
import type { AgentTimelineRow } from "../agent-timeline-store-types.js";
import { projectTimelineRows } from "../timeline-projection.js";

const markdown = new MarkdownIt({ html: false });
const PAGE_SIZE = 200;
interface SearchLocation {
  seq: number;
  role: "user" | "assistant";
  count: number;
}
interface SearchInput {
  rows: readonly AgentTimelineRow[];
  query: string;
  cursor?: number;
}

// Discovery is deliberately approximate. Only the client can verify displayed text, so
// `count` estimates rendered occurrences and the client replaces it with the rendered
// count once the message is on screen. Blocks are counted separately, and the Markdown
// source is never searched whole, because a match the client cannot highlight — across
// a block boundary, or on syntax the reader never sees — still inflates the total until
// navigation reaches that message and drops it.
function searchableBlocks(text: string): string[] {
  return markdown
    .parse(text, {})
    .map((token) => {
      if (token.type === "inline") {
        return (token.children ?? [])
          .map((child) => {
            if (child.type === "text" || child.type === "code_inline") return child.content;
            if (child.type === "softbreak" || child.type === "hardbreak") return "\n";
            return "";
          })
          .join("");
      }
      if (token.type === "fence" || token.type === "code_block") return token.content;
      return "";
    })
    .filter(Boolean);
}

/** The query's words in order, any whitespace between, case-insensitive: one rule for the daemon and providers. */
export function searchPattern(query: string): RegExp {
  return providerSearchPattern(query);
}

function countMatches(text: string, pattern: RegExp): number {
  let count = 0;
  for (const _ of text.matchAll(pattern)) count += 1;
  return count;
}

// Raw-text prefilter, so a message that cannot match skips MarkdownIt.parse. Rendered text keeps the
// raw characters in order and only drops syntax, except where it decodes entities (`&amp;`), drops an
// image's alt text, or hides a link target between two runs of text (`[a](url)b`). So a pattern of
// letters, digits and whitespace runs that matches the rendered text also matches the raw text with
// the characters Markdown can put inside or between words removed (emphasis, code and strike
// delimiters, escapes, brackets, blockquote markers), either with every simple link target removed
// or with none (a `](x)` that is not a link stays visible). Entities, images, reference links, link
// targets with spaces or parentheses, and any other pattern always take the full parse.
const WORD_PATTERN = /^(?:[\p{L}\p{N}]|\\s\+)+$/u;
const OPAQUE_MARKDOWN = /&|!\[|\]\[/;
const LINK_OPEN = /\]\(/g;
const SIMPLE_LINK_TARGET = /\]\([^()\s]*\)/g;
const INLINE_MARKUP = /[*_~`\\<>[\]]/g;

function occurrences(text: string, pattern: RegExp): number {
  let found = 0;
  for (const _ of text.matchAll(pattern)) found += 1;
  return found;
}

function patternFound(text: string, pattern: RegExp): boolean {
  pattern.lastIndex = 0;
  const found = pattern.test(text.replace(INLINE_MARKUP, ""));
  pattern.lastIndex = 0;
  return found;
}

/** False only when the rendered Markdown of `text` cannot contain a match of `pattern`. */
export function renderedMayMatch(text: string, pattern: RegExp): boolean {
  if (!WORD_PATTERN.test(pattern.source) || OPAQUE_MARKDOWN.test(text)) return true;
  const links = occurrences(text, LINK_OPEN);
  if (links === 0) return patternFound(text, pattern);
  if (occurrences(text, SIMPLE_LINK_TARGET) !== links) return true;
  return patternFound(text, pattern) || patternFound(text.replace(SIMPLE_LINK_TARGET, ""), pattern);
}

/** The text a reader sees in a message: rendered blocks for the assistant, the literal text for the user. */
export function messageBlocks(role: "user" | "assistant", text: string): string[] {
  const raw = text.replace(/\r/g, "");
  return role === "assistant" ? searchableBlocks(raw) : [raw];
}

export function countMessageMatches(
  role: "user" | "assistant",
  text: string,
  pattern: RegExp,
): number {
  if (role === "assistant" && !renderedMayMatch(text.replace(/\r/g, ""), pattern)) return 0;
  return messageBlocks(role, text).reduce((sum, block) => sum + countMatches(block, pattern), 0);
}

/** A timeline's user and assistant messages, oldest first, as the reader sees them. */
export function timelineMessages(
  rows: readonly AgentTimelineRow[],
): Array<{ role: "user" | "assistant"; text: string }> {
  const messages: Array<{ role: "user" | "assistant"; text: string }> = [];
  for (const entry of projectTimelineRows({ rows, mode: "projected" })) {
    const item = entry.item;
    if (item.type === "user_message") messages.push({ role: "user", text: item.text });
    if (item.type === "assistant_message") messages.push({ role: "assistant", text: item.text });
  }
  return messages;
}

/** searchTimeline over a history read a batch at a time, oldest first. */
export async function searchHistory(
  batches: AsyncIterable<readonly AgentTimelineRow[]>,
  query: string,
  cursor = 0,
): Promise<{ locations: SearchLocation[]; nextCursor: number | null }> {
  const locations: SearchLocation[] = [];
  if (!query.trim()) return { locations, nextCursor: null };
  for await (const rows of batches) {
    const found = await searchTimeline({ rows, query, cursor });
    locations.push(...found.locations);
    if (found.nextCursor !== null || locations.length > PAGE_SIZE) {
      const page = locations.slice(0, PAGE_SIZE);
      return { locations: page, nextCursor: page.at(-1)!.seq };
    }
  }
  return { locations, nextCursor: null };
}

export async function searchTimeline({
  rows,
  query,
  cursor = 0,
}: SearchInput): Promise<{ locations: SearchLocation[]; nextCursor: number | null }> {
  const locations: SearchLocation[] = [];
  if (!query.trim()) return { locations, nextCursor: null };
  const pattern = searchPattern(query);
  let lastYield = performance.now();
  for (const entry of projectTimelineRows({ rows, mode: "projected" })) {
    if (entry.seqEnd <= cursor) continue;
    const item = entry.item;
    if (item.type !== "user_message" && item.type !== "assistant_message") continue;
    const count = countMessageMatches(
      item.type === "user_message" ? "user" : "assistant",
      item.text,
      pattern,
    );
    if (count) {
      if (locations.length === PAGE_SIZE) {
        return { locations, nextCursor: locations[PAGE_SIZE - 1]!.seq };
      }
      locations.push({
        seq: entry.seqEnd,
        role: item.type === "user_message" ? "user" : "assistant",
        count,
      });
    }
    if (performance.now() - lastYield >= 8) {
      await setImmediate();
      lastYield = performance.now();
    }
  }
  return { locations, nextCursor: null };
}
