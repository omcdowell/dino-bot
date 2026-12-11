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

export async function searchTimeline({ rows, query, cursor = 0 }: SearchInput) {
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
