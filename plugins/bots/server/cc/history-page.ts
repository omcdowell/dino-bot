/**
 * Pages of a bot's whole history, read from its OptChat log on demand (provider `session.history`).
 *
 * A chat opens with the newest page; the daemon asks for older ones as the person scrolls up, back to entry 0, and
 * keeps none of them. Read from the log's files (the active memory's `main/*.jsonl`, an import's `000-import.jsonl`
 * included), without an engine or an open chat, so any engine's chat can use it.
 *
 * A row's `position` is its place in the log, the same whichever page it comes in: it starts at its entry's index + 1
 * and ends just before the next shown row, so what makes no row (a call's result, a note, a rewound range) belongs to
 * the row before it and the daemon sees no holes.
 */
import { open, readdir, readFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { ProviderHistoryPage, ProviderHistoryRow, ProviderHistorySelector, ProviderPersistence } from "@getpaseo/plugin/server/provider";
import { logDir } from "./history-search";
import { piImageText, promptImages, replayItems, startsReplay, type LogEntry } from "./provider";
import { hiddenOf, shown } from "./sessions";

export type HistorySelector = ProviderHistorySelector;
export type HistoryPage = ProviderHistoryPage;

/** Rows a chat opens with (as many as the 400 entries it had before, a call and its result being one row)... */
export const FIRST_PAGE_ROWS = 200;
/** ...and more, until it has this many messages, so tool calls cannot crowd them out... */
export const FIRST_PAGE_MESSAGES = 30;
/** ...up to this much of the log: what the daemon holds for an open chat stays bounded. */
const PAGE_ENTRIES = 2000;
const PAGE_CHARS = 4_000_000;

interface LogFile {
  path: string;
  /** The index of its first entry. */
  first: number;
}

/** Each file's first index: it never changes, the log is only appended to. */
const firsts = new Map<string, number>();

async function firstIndex(path: string): Promise<number | null> {
  const known = firsts.get(path);
  if (known !== undefined) return known;
  let first: number | undefined;
  const file = await open(path, "r");
  try {
    const { buffer, bytesRead } = await file.read(Buffer.alloc(64), 0, 64, 0);
    const head = /^\s*\{"i":(\d+)[,}]/.exec(buffer.toString("utf8", 0, bytesRead));
    if (head) first = Number(head[1]);
  } finally {
    await file.close();
  }
  first ??= parse(await readFile(path, "utf8"))[0]?.i;
  if (first === undefined) return null;
  firsts.set(path, first);
  return first;
}

function parse(text: string): LogEntry[] {
  const out: LogEntry[] = [];
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    try {
      const e = JSON.parse(line) as LogEntry;
      if (typeof e.i === "number" && typeof e.text === "string") out.push(e);
    } catch {} // a line being written
  }
  return out;
}

/** The log for one request: whole files, read when an entry of theirs is asked for. */
class Log {
  private readonly read = new Map<string, LogEntry[]>();
  private constructor(private readonly files: LogFile[]) {}

  static async open(dir: string): Promise<Log> {
    const names = (await readdir(dir).catch(() => [] as string[])).filter((n) => n.endsWith(".jsonl"));
    const files: LogFile[] = [];
    for (const name of names) {
      const path = join(dir, name);
      const first = await firstIndex(path);
      if (first !== null) files.push({ path, first });
    }
    return new Log(files.sort((a, b) => a.first - b.first));
  }

  private async entries(file: LogFile): Promise<LogEntry[]> {
    let entries = this.read.get(file.path);
    if (!entries) this.read.set(file.path, (entries = parse(await readFile(file.path, "utf8"))));
    return entries;
  }

  /** Entries with index < `end`, newest first. */
  async *back(end: number): AsyncGenerator<LogEntry> {
    for (const file of [...this.files].reverse()) {
      if (file.first >= end) continue;
      const entries = await this.entries(file);
      for (let k = entries.length - 1; k >= 0; k--) if (entries[k]!.i < end) yield entries[k]!;
    }
  }

  /** Entries with index >= `start`, oldest first. */
  async *forward(start: number): AsyncGenerator<LogEntry> {
    for (const [k, file] of this.files.entries()) {
      if ((this.files[k + 1]?.first ?? Infinity) <= start) continue;
      for (const e of await this.entries(file)) if (e.i >= start) yield e;
    }
  }
}

const isRow = (e: LogEntry) => e.kind === "user" || e.kind === "talk" || e.kind === "tool";
const isMessage = (e: LogEntry) => e.kind === "user" || e.kind === "talk";

/**
 * The rows of the shown entries from `from` to `to` (inclusive; both make rows). The log around them is read as far as
 * needed to give each call its result and the last row its end: back to where no earlier call can still be open, and on
 * to the next row, past the results still to come.
 */
async function rowsBetween(log: Log, from: number, to: number, visible: (e: { i: number }) => boolean, imageDir: string): Promise<ProviderHistoryRow[]> {
  const entries: LogEntry[] = [];
  let later: LogEntry | undefined;
  for await (const e of log.back(from + 1)) {
    if (later && startsReplay(later, e)) break;
    entries.push(e);
    if (e.kind !== "note") later = e;
  }
  entries.reverse();
  let waiting = 0;
  for (const e of entries) waiting += e.kind === "tool" ? 1 : e.kind === "echo" ? -1 : 0;
  let next: number | undefined;
  let previous = entries.findLast((e) => e.kind !== "note");
  let last = from;
  for await (const e of log.forward(from + 1)) {
    if (e.i > to) {
      if (next === undefined && isRow(e) && visible(e)) next = e.i;
      if (next !== undefined && (waiting <= 0 || startsReplay(e, previous))) break;
    }
    last = e.i;
    entries.push(e);
    waiting += e.kind === "tool" ? 1 : e.kind === "echo" ? -1 : 0;
    if (e.kind !== "note") previous = e;
  }
  const rows: ProviderHistoryRow[] = [];
  for (const { timestamp, item } of replayItems(entries)) {
    const i = Number(item.id.slice(2));
    if (i < from || i > to || !visible({ i })) continue;
    if (rows.length) rows.at(-1)!.position.end = i;
    // The images the person sent show again (the daemon stores them by content).
    const sent = item.type === "user_message" ? promptImages(item.text, imageDir) : null;
    rows.push({
      item: sent ? ({ ...item, text: piImageText(sent.text), ...(sent.images.length ? { images: sent.images } : {}) } as typeof item) : item,
      timestamp,
      position: { start: i + 1, end: next ?? last + 1 },
    });
  }
  return rows;
}

export async function readBotHistory(input: {
  persistence: ProviderPersistence;
  select: HistorySelector;
  botsRoot: string;
  optchatHome: string;
}): Promise<HistoryPage> {
  const { select } = input;
  const none: HistoryPage = { rows: [], older: false, newer: false };
  const bot = (input.persistence.data as { bot?: unknown } | null)?.bot;
  const dir = typeof bot === "string" ? logDir(bot, input.botsRoot, input.optchatHome) : null;
  if (!dir) return none;
  const profileDir = join(input.optchatHome, "profiles", readFileSync(join(input.botsRoot, bot as string, ".optchat-profile"), "utf8").trim());
  const log = await Log.open(dir);
  const visible = shown(hiddenOf(input.persistence));
  const rows = (from: number, to: number) => rowsBetween(log, from, to, visible, profileDir);

  if ("ids" in select) {
    const wanted = new Set(select.ids.flatMap((id) => (/^m-\d+$/.test(id) ? [Number(id.slice(2))] : [])));
    const out: ProviderHistoryRow[] = [];
    for (const i of [...wanted].sort((a, b) => a - b)) out.push(...(await rows(i, i)));
    return { rows: out, older: false, newer: false };
  }

  if ("after" in select) {
    const roles = select.roles;
    const wanted = (e: LogEntry) => isRow(e) && visible(e) && (!roles || roles.includes(e.kind === "user" ? "user" : e.kind === "talk" ? "assistant" : ("tool" as never)));
    const found: number[] = [];
    let newer = false;
    for await (const e of log.forward(Math.max(0, select.after))) {
      if (!wanted(e)) continue;
      if (found.length === select.limit) {
        newer = true;
        break;
      }
      found.push(e.i);
    }
    if (!found.length) return none;
    const keep = new Set(found.map((i) => `m-${i}`));
    return { rows: (await rows(found[0]!, found.at(-1)!)).filter((r) => keep.has(r.item.id)), older: false, newer };
  }

  const first = select.before === null;
  let from: number | undefined;
  let to: number | undefined;
  let count = 0;
  let messages = 0;
  let entries = 0;
  let chars = 0;
  let older = false;
  for await (const e of log.back(first ? Infinity : select.before! - 1)) {
    entries++;
    chars += e.text.length;
    if (!isRow(e) || !visible(e)) continue;
    const full = count >= select.limit && (!first || messages >= FIRST_PAGE_MESSAGES);
    if (count > 0 && (full || entries > PAGE_ENTRIES || chars > PAGE_CHARS)) {
      older = true;
      break;
    }
    from = e.i;
    to ??= e.i;
    count++;
    if (isMessage(e)) messages++;
  }
  if (from === undefined || to === undefined) return none;
  return { rows: await rows(from, to), older, newer: !first };
}

/**
 * What a chat opens with. Read again if the engine logged more meanwhile, so the caller, which emits it without
 * waiting for anything else, leaves out nothing and repeats nothing of a running turn.
 */
export async function openingHistory(input: Omit<Parameters<typeof readBotHistory>[0], "select">, logged: () => number): Promise<HistoryPage> {
  for (;;) {
    const at = logged();
    const page = await readBotHistory({ ...input, select: { before: null, limit: FIRST_PAGE_ROWS } });
    if (logged() === at) return page;
  }
}
