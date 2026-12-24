/**
 * The app's chat search over a Claude Code or Antigravity bot's whole history (provider `session.search`).
 *
 * A bot's chats all replay its one OptChat log, and only its newest entries (CcEngine.recent), so the daemon cannot
 * search a bot chat from its timeline: a word from last month is in the log, not in any chat's rows. This reads the
 * log itself (the profile's active memory, `main/*.jsonl`), read only, without opening the chat or starting an
 * engine, and skips what the chat rewound past (its persistence's hidden ranges), as its replay does.
 *
 * Fast on large logs: each day file's user and answer lines are kept in memory, read again only when the file's size
 * or mtime changes (today's file, as the bot writes it), so a search reads only text, newest day first, and stops at
 * `limit` matches. The first search of a log reads it once, a file at a time, letting the daemon work in between.
 */
import { readdir, readFile, stat } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import { providerSearchPattern, type ProviderPersistence, type ProviderSearchMessage } from "@getpaseo/plugin/server/provider";
import { memoryDirectory } from "pi-optchat/api";
import { realDir } from "../data-root.mjs";
import { hiddenOf, shown } from "./sessions";

interface LogLine {
  i: number;
  role: "user" | "assistant";
  text: string;
  date: string;
}

interface DayFile {
  size: number;
  mtimeMs: number;
  lines: LogLine[];
}

const days = new Map<string, DayFile>();

const BOT = /^[a-z0-9][a-z0-9_.-]{0,63}$/i;
const PROFILE = /^[a-z0-9][a-z0-9_-]{0,63}$/;

/** The user and answer lines of one day file of the log (cached by size and mtime); a damaged line is skipped. */
async function dayLines(file: string): Promise<LogLine[]> {
  const info = await stat(file);
  const cached = days.get(file);
  if (cached && cached.size === info.size && cached.mtimeMs === info.mtimeMs) return cached.lines;
  const lines: LogLine[] = [];
  for (const raw of (await readFile(file, "utf8")).split("\n")) {
    if (!raw.trim()) continue;
    try {
      const e = JSON.parse(raw) as { i?: unknown; kind?: unknown; text?: unknown; date?: unknown };
      if ((e.kind !== "user" && e.kind !== "talk") || typeof e.text !== "string" || typeof e.i !== "number") continue;
      lines.push({ i: e.i, role: e.kind === "user" ? "user" : "assistant", text: e.text, date: typeof e.date === "string" ? e.date : "" });
    } catch {}
  }
  days.set(file, { size: info.size, mtimeMs: info.mtimeMs, lines });
  return lines;
}

/** The bot's log folder: `<optchatHome>/profiles/<profile>`'s active memory `main`; null when the bot has none. */
export function logDir(bot: string, botsRoot: string, optchatHome: string): string | null {
  if (!BOT.test(bot)) return null;
  let profile = "";
  try {
    profile = readFileSync(join(realDir(botsRoot), bot, ".optchat-profile"), "utf8").trim();
  } catch {
    return null;
  }
  if (!PROFILE.test(profile)) return null;
  return join(memoryDirectory(join(optchatHome, "profiles", profile)), "main");
}

/** The chat's messages matching `query`, newest first, at most `limit`. */
export async function searchBotHistory(input: {
  persistence: ProviderPersistence;
  query: string;
  limit?: number;
  botsRoot: string;
  optchatHome: string;
}): Promise<ProviderSearchMessage[]> {
  const limit = input.limit ?? 1;
  const bot = (input.persistence.data as { bot?: unknown } | null)?.bot;
  if (!input.query.trim() || typeof bot !== "string") return [];
  const dir = logDir(bot, input.botsRoot, input.optchatHome);
  if (!dir) return [];
  let names: string[];
  try {
    names = (await readdir(dir)).filter((n) => n.endsWith(".jsonl")).sort().reverse();
  } catch {
    return [];
  }
  const visible = shown(hiddenOf(input.persistence));
  const pattern = providerSearchPattern(input.query);
  const out: ProviderSearchMessage[] = [];
  for (const name of names) {
    const fresh = !days.has(join(dir, name));
    let lines: LogLine[];
    try {
      lines = await dayLines(join(dir, name));
    } catch {
      continue; // gone since the listing (a rename), or unreadable: the rest still searches
    }
    for (let k = lines.length - 1; k >= 0; k--) {
      const line = lines[k]!;
      if (!visible(line)) continue;
      pattern.lastIndex = 0;
      if (!pattern.test(line.text)) continue;
      out.push({ role: line.role, text: line.text, ...(line.date ? { at: line.date } : {}) });
      if (out.length >= limit) return out;
    }
    if (fresh) await setImmediate();
  }
  return out;
}

/** For tests: forget what was read. */
export function clearHistorySearchCache(): void {
  days.clear();
}
