import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { createInterface } from "node:readline";
import { getUserMessageText } from "./history-mapper.js";

/**
 * A pi session's user and assistant text, read from its session file without starting pi (chat
 * search over chats that are not loaded, archived ones included). Pi sessions are trees: every
 * entry names its parent, and the chat is the path from the last entry back to the root, so a
 * branch left by a rewind is skipped. Thinking, tool calls and tool results are left out, as the
 * per-chat find leaves them out.
 *
 * Long-lived bot sessions reach hundreds of MB, nearly all tool output, against a few MB of text.
 * So the file is streamed by line, only user and assistant lines are parsed whole (the others give
 * up just their id and parent from the line's head), and the text is cached by path, size and
 * modification time: an archived chat's file never changes, so it is read once per daemon run.
 */

export interface PiStoredMessage {
  role: "user" | "assistant";
  text: string;
}

interface Node {
  parentId: string | null;
  message: PiStoredMessage | null;
}

interface CacheEntry {
  key: string;
  messages: PiStoredMessage[];
  chars: number;
}

/** Cached text across all sessions, in UTF-16 code units (~2 bytes each). */
const CACHE_MAX_CHARS = 24 * 1024 * 1024;
const cache = new Map<string, CacheEntry>();
let cachedChars = 0;

// pi writes `{"type":…,"id":…,"parentId":…` first on every line.
const HEAD = /^\{"type":"([^"]*)","id":"([^"]*)","parentId":(?:null|"([^"]*)")/;
const MESSAGE_ROLE =
  /^\{"type":"message","id":"[^"]*","parentId":(?:null|"[^"]*"),"timestamp":"[^"]*","message":\{"role":"([^"]*)"/;

function assistantText(content: unknown): string {
  if (!Array.isArray(content)) return "";
  return content
    .filter(
      (block): block is { type: "text"; text: string } =>
        typeof block === "object" &&
        block !== null &&
        block.type === "text" &&
        typeof block.text === "string",
    )
    .map((block) => block.text)
    .join("\n\n");
}

function messageOf(entry: Record<string, unknown>): PiStoredMessage | null {
  if (entry.type !== "message") return null;
  const message = entry.message as { role?: unknown; content?: unknown } | undefined;
  if (!message) return null;
  if (message.role === "user") {
    const content = message.content;
    const text =
      typeof content === "string" || Array.isArray(content)
        ? getUserMessageText(content as Parameters<typeof getUserMessageText>[0])
        : "";
    return text ? { role: "user", text } : null;
  }
  if (message.role === "assistant") {
    const text = assistantText(message.content);
    return text ? { role: "assistant", text } : null;
  }
  return null;
}

function parseLine(line: string): { id: string; node: Node } | null {
  const head = HEAD.exec(line);
  if (head) {
    const role = MESSAGE_ROLE.exec(line)?.[1];
    if (role !== "user" && role !== "assistant" && role !== undefined) {
      return { id: head[2]!, node: { parentId: head[3] ?? null, message: null } };
    }
    if (head[1] !== "message") {
      return { id: head[2]!, node: { parentId: head[3] ?? null, message: null } };
    }
  }
  let entry: unknown;
  try {
    entry = JSON.parse(line);
  } catch {
    return null; // a torn last line (pi was writing) or junk
  }
  if (typeof entry !== "object" || entry === null) return null;
  const record = entry as Record<string, unknown>;
  if (typeof record.id !== "string") return null;
  return {
    id: record.id,
    node: {
      parentId: typeof record.parentId === "string" ? record.parentId : null,
      message: messageOf(record),
    },
  };
}

async function readSession(file: string): Promise<PiStoredMessage[]> {
  const nodes = new Map<string, Node>();
  let leaf: string | null = null;
  const lines = createInterface({
    input: createReadStream(file, { encoding: "utf8" }),
    crlfDelay: Infinity,
  });
  for await (const line of lines) {
    if (!line) continue;
    const parsed = parseLine(line);
    if (!parsed) continue;
    nodes.set(parsed.id, parsed.node);
    leaf = parsed.id;
  }
  const path: PiStoredMessage[] = [];
  const seen = new Set<string>();
  for (let id = leaf; id !== null && !seen.has(id); ) {
    seen.add(id);
    const node = nodes.get(id);
    if (!node) break;
    if (node.message) path.push(node.message);
    id = node.parentId;
  }
  return path.toReversed();
}

function remember(file: string, entry: CacheEntry): void {
  const previous = cache.get(file);
  if (previous) {
    cache.delete(file);
    cachedChars -= previous.chars;
  }
  if (entry.chars > CACHE_MAX_CHARS) return;
  cache.set(file, entry);
  cachedChars += entry.chars;
  for (const [oldest, old] of cache) {
    if (cachedChars <= CACHE_MAX_CHARS) break;
    cache.delete(oldest);
    cachedChars -= old.chars;
  }
}

export async function readPiStoredMessages(file: string): Promise<PiStoredMessage[] | null> {
  let key: string;
  try {
    const info = await stat(file);
    key = `${info.size}:${info.mtimeMs}`;
  } catch {
    return null;
  }
  const hit = cache.get(file);
  if (hit?.key === key) {
    cache.delete(file); // most recently used last
    cache.set(file, hit);
    return hit.messages;
  }
  let messages: PiStoredMessage[];
  try {
    messages = await readSession(file);
  } catch {
    return null;
  }
  remember(file, {
    key,
    messages,
    chars: messages.reduce((sum, message) => sum + message.text.length, 0),
  });
  return messages;
}
