/**
 * How a message reaches a Claude Code bot's TUI: the engine types it with `herdr agent prompt` (no mod submits), so
 * a Stop never holds it (Claude Code holds a mod's input after a Stop until the person types; typed text is the
 * person's). Typing has hazards (research/friend/report-cc-herdr-delivery.md, section 4); the guards are here:
 *
 * - the text is normalised as the TUI would change it (CR/CRLF to LF, tab to 4 spaces, NFC, no control characters),
 *   so the engine's receipt match (the logged user message against the item's text) holds;
 * - a text that opens with `/` (a command), `!` (bash mode), `-` (a herdr option) or other ASCII punctuation gets a
 *   leading space, so it is plain text; the labels (`[dm …]`, `[room …]`) open with `[` and are kept as they are;
 * - a very long text goes in a file the message points to.
 */
import { closeSync, mkdirSync, openSync, readSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { MemoryHost } from "./memory-host";

/**
 * What the SDK runtime (sdk-runtime.ts) tells the engine besides its own inbox work (attach):
 * - permission: a tool call waits for the owner's answer (canUseTool); permission-done: answered or gone.
 */
export type CcDeliveryEvent =
  | { type: "permission"; id: string; tool: string; input: Record<string, unknown>; title?: string; description?: string }
  | { type: "permission-done"; id: string }
  /** The plan's windows as the API reported them (rate_limit_event); percentUsed 0-100. */
  | { type: "rate-limits"; rateLimits: Array<{ kind: string; percentUsed: number; resetsAt?: string }> };

/** What the engine needs from the bot's Claude Code: its TUI (server/cc/launch.ts) or its SDK session (sdk-runtime.ts). */
export interface CcDelivery {
  /** herdr's state of the TUI: idle, done, working, blocked, unknown; `gone` when no such agent; `restarting` while
   * launch.ts starts it again on newer bot code (the engine waits, as for any state but idle and done). */
  state(): Promise<string>;
  /**
   * Types the text and Enter (`herdr agent prompt`, no --wait). `code` is herdr's error code (agent_blocked …). The
   * SDK runtime sends it as a user message instead (`id`: the item's, its ack names it).
   */
  prompt(text: string, id?: string): Promise<{ ok: true } | { ok: false; code: string; message?: string }>;
  /** The SDK runtime's permission requests and rate limits. Absent for the TUI. */
  subscribe?(listener: (e: CcDeliveryEvent) => void): () => void;
  /**
   * The SDK runtime takes the bot's inbox over (sdk-runtime.ts): it sends each item itself, once, and reports its
   * ack by id, its fold into a running turn, or its drop as the engine's events. Absent for the TUI. -> detach.
   */
  attach?(host: MemoryHost): () => void;
  /**
   * Whether the bot's delivery is the SDK runtime's now (attach): the engine's pump then only asks it to send what it
   * can (flush), with no typing, ack deadline or retype. Absent or false: the TUI's ways.
   */
  selfAck?(): boolean;
  /** Sends the next item if it can now (SDK runtime). */
  flush?(): Promise<void>;
  /** Starts OptChat's compaction after a turn (the SDK runtime: a /compact message); absent: the trigger mod does it. */
  startCompaction?(): Promise<void>;
  /** Clears the composer of a text typed there and not submitted (before it is typed again). */
  clear(text: string): Promise<void>;
  /** The TUI's session transcript (JSONL), if herdr knows it. */
  sessionFile(): Promise<string | null>;
}

/** Most bytes typed; a longer text goes in a file. Measured fine at 31 KB. */
export const MAX_TYPED_BYTES = 64_000;

/** The text as the TUI keeps it when typed (so the receipt match holds): LF only, tabs as 4 spaces, NFC, no controls. */
export function normalise(text: string): string {
  return (
    text
      .replace(/\r\n?/g, "\n")
      .replace(/\t/g, "    ")
      .normalize("NFC")
      // C0 controls but LF, DEL and C1 controls (ESC sequences lose their ESC, so the rest stays as text).
      .replace(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/g, "")
  );
}

/**
 * ASCII punctuation the composer may read as a mode or command (`/` command, `!` bash, `#`, `&`, `-` herdr's argv):
 * any of it but the openers SAFE_START names.
 */
const RISKY_START = /^[!-\/:-@\[-`{-~]/;
const SAFE_START = /^[\[("'`]/;

/** A leading space when the first character could be a command or mode; trimmed first. */
export function guardLeading(text: string): string {
  const t = text.trim();
  return RISKY_START.test(t) && !SAFE_START.test(t) ? ` ${t}` : t;
}

/** The text to type for an item: normalised and guarded; over MAX_TYPED_BYTES, a pointer to a file holding it. */
export function typedText(text: string, id: string, spillDir: string): string {
  const t = guardLeading(normalise(text));
  if (Buffer.byteLength(t) <= MAX_TYPED_BYTES) return t;
  mkdirSync(spillDir, { recursive: true, mode: 0o700 });
  const file = join(spillDir, `${id.replace(/[^A-Za-z0-9_-]/g, "_")}.txt`);
  writeFileSync(file, text, { mode: 0o600 });
  const first = t.trimStart().split("\n", 1)[0]!;
  const label = /^\[(dm|room) [^\]\n]*\]$/.test(first) ? `${first}\n` : "";
  return `${label}(This message is ${Buffer.byteLength(text)} bytes, too long to type: it is in ${file}. Read that file for the whole message; if Read cuts its long lines, \`cat\` it with Bash.)`;
}

/** Bot traffic (a bot DM, a room message or task), by its label; else the owner's own message. */
export const isBotTraffic = (text: string) => /^\s*\[(dm|room) /.test(text);

/** A prompt without the view a new session's first prompt carries in front of it. */
export const afterView = (t: string) => (t.startsWith("<chat>") && t.includes("</chat>") ? t.slice(t.indexOf("</chat>") + 7).trim() : t);

/**
 * pasted_content tags, open or close, with or without an id, with the line breaks around them. Claude Code 2.1.332+
 * (with nonessential traffic off, as bots run it) wraps a typed text over 800 characters or with more than 2 newlines
 * (the paste threshold) as `\n\n<pasted_content id="xxxx">\n…\n</pasted_content id="xxxx">\n`, in the hook's text
 * and the transcript. The id is per session (every message gets the same one), so it is never matched on.
 */
const PASTED_TAG = /\n*[ \t]*<\/?pasted_content(?:\s+id\s*=\s*"[^"\n]*")?\s*>[ \t]*\n?/g;

/** The text without Claude Code's pasted_content wrapping (any id, nested, whitespace variants); else as it was. */
export const unwrapPasted = (t: string) => (t.includes("pasted_content") ? t.replace(PASTED_TAG, "\n") : t);

/** A prompt as the person or bot sent it: CR/LF normalised, no view in front, no pasted_content wrapping, trimmed. */
export const plainPrompt = (t: string) => afterView(unwrapPasted(normalise(t)).trim()).trim();

/**
 * The delivery id in a prompt's header line: a DM's (`[dm <id> from …]`) or a room message's (`[room … msg <id>]`);
 * null for anything else (the owner's own text, a room block). What the engine typed and the hook reports share it,
 * whatever Claude Code did to the body.
 */
export function deliveryId(text: string): string | null {
  const first = plainPrompt(text).split("\n", 1)[0]!;
  const m = /^\[dm ([A-Za-z0-9_-]{4,}) [^\]\n]*\]/.exec(first) ?? /^\[room [^\]\n]* msg ([A-Za-z0-9_-]{4,})(?: [^\]\n]*)?\]/.exec(first);
  return m ? m[1]! : null;
}

/**
 * A typed text, as the mods report it, is the item's: the same delivery id when the item has one; else the same text
 * once normalised, unwrapped and without a view in front.
 */
export function sameText(typed: string, itemText: string): boolean {
  const b = plainPrompt(itemText);
  if (!b) return false;
  const id = deliveryId(itemText);
  if (id) return deliveryId(typed) === id;
  return plainPrompt(typed) === b;
}

/**
 * Whether the TUI's transcript holds the text, written at or after `since` (ms): `user` as a user message (a typed
 * text whose ack, the mod's hook, was lost), `queued` as a message Claude Code put into a running turn (a
 * `queued_command` attachment: typed just as a turn started). Reads the last 4 MB at most.
 */
export function transcriptHas(file: string, text: string, since: number): "user" | "queued" | null {
  const want = plainPrompt(text);
  if (!want) return null;
  const has = (t: string) => plainPrompt(t).includes(want);
  let raw = "";
  try {
    const size = statSync(file).size;
    const len = Math.min(size, 4 * 1024 * 1024);
    const buf = Buffer.alloc(len);
    const fd = openSync(file, "r");
    try {
      readSync(fd, buf, 0, len, size - len);
    } finally {
      closeSync(fd);
    }
    raw = buf.toString("utf8");
  } catch {
    return null;
  }
  for (const line of raw.split("\n")) {
    if (!line.includes('"user"') && !line.includes("queued_command")) continue;
    let m: { type?: unknown; timestamp?: unknown; message?: { role?: unknown; content?: unknown }; attachment?: { type?: unknown; prompt?: unknown } };
    try {
      m = JSON.parse(line);
    } catch {
      continue;
    }
    const at = typeof m.timestamp === "string" ? Date.parse(m.timestamp) : NaN;
    if (Number.isFinite(at) && at < since - 2000) continue;
    if (m.type === "attachment" && m.attachment?.type === "queued_command") {
      if (typeof m.attachment.prompt === "string" && has(m.attachment.prompt)) return "queued";
      continue;
    }
    if (m.type !== "user" && m.message?.role !== "user") continue;
    const c = m.message?.content;
    const texts = typeof c === "string" ? [c] : Array.isArray(c) ? c.flatMap((b) => (b && typeof b.text === "string" ? [b.text] : [])) : [];
    if (texts.some(has)) return "user";
  }
  return null;
}
