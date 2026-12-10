/**
 * DinoBot's data root, written by the daemon (DINOBOT_HOME/README.md documents the formats):
 *   data/chats/<id>/log.jsonl   the normalised chat log: one JSON object per message, tool call, turn
 *   data/chats/<id>/meta.json   title, bot, engine, model, folder, created
 *   data/ledger/usage-<yyyy-mm>.jsonl   the one usage ledger (tokens and cost per turn)
 *
 * One writer: the agent manager calls `item` for every live timeline row it records (history
 * replays are not logged again) and `turn` when a turn ends. Appends are whole lines in one write;
 * a line cut short by a crash is trimmed before the next append, and readers skip it.
 *
 * The chat's cost the app shows (agent.lastUsage.totalCostUsd) comes from the ledger: `meterCost`
 * adds the chat's ledger lines (the daemon's turns plus OptChat's compaction and sub-agent lines)
 * to what the engine reported since the last line.
 */
import {
  closeSync,
  existsSync,
  fstatSync,
  ftruncateSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  realpathSync,
  renameSync,
  statSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { randomUUID } from "node:crypto";
import path from "node:path";
import type { AgentTimelineItem, AgentUsage } from "../agent/agent-sdk-types.js";

export const DATA_LOG_FORMAT = 1;

export interface DataLogChat {
  id: string;
  provider: string;
  cwd: string | null;
  title?: string | null;
  model?: string | null;
  sessionId?: string | null;
  createdAt?: string | null;
}

export type TurnStatus = "completed" | "failed" | "canceled";

interface Totals {
  input: number;
  cached: number;
  output: number;
  cost: number;
}

/** An engine's running totals for its session (null: not reported). */
interface Cumulative {
  session: string | null;
  input: number | null;
  cached: number | null;
  output: number | null;
  cost: number | null;
}

interface ChatState {
  seq: number;
  pending: { kind: "assistant" | "reasoning"; text: string; ts: string } | null;
  last: Cumulative | null;
  metaKey: string;
}

const num = (n: unknown): number => (typeof n === "number" && Number.isFinite(n) ? n : 0);

function realDir(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

/** Trims a last line a crash cut short (no newline at the end). */
function trimPartialTail(fd: number): void {
  const size = fstatSync(fd).size;
  if (size === 0) return;
  const tail = Buffer.alloc(Math.min(size, 65536));
  readSync(fd, tail, 0, tail.length, size - tail.length);
  if (tail[tail.length - 1] === 0x0a) return;
  const nl = tail.lastIndexOf(0x0a);
  // Without a newline in the last 64 kB the file is one cut-short line, or too long to tell: keep it.
  if (nl >= 0 || size <= tail.length) ftruncateSync(fd, size - tail.length + nl + 1);
}

/** Appends one line in one write. A partial last line (a crash mid-write) is trimmed first. */
function appendLine(file: string, line: string, checked: Set<string>): void {
  const fd = openSync(file, "a+", 0o600);
  try {
    if (!checked.has(file)) {
      checked.add(file);
      trimPartialTail(fd);
    }
    writeSync(fd, `${line}\n`);
  } finally {
    closeSync(fd);
  }
}

/** Complete lines of a JSONL file (a last line without its newline is skipped). */
function readLines(file: string): unknown[] {
  let text = "";
  try {
    text = readFileSync(file, "utf8");
  } catch {
    return [];
  }
  const parts = text.split("\n");
  parts.pop();
  const out: unknown[] = [];
  for (const line of parts) {
    if (!line.trim()) continue;
    try {
      out.push(JSON.parse(line));
    } catch {
      // A bad line is skipped; the rest of the log still reads.
    }
  }
  return out;
}

export class DataLog {
  private readonly chats = new Map<string, ChatState>();
  private readonly checked = new Set<string>();
  private readonly ledgerOffsets = new Map<string, number>();
  private readonly ledgerCost = new Map<string, number>();
  private readonly ledgerIds = new Set<string>();
  readonly chatsDir: string;
  readonly ledgerDir: string;
  private readonly botsRoot: string;

  constructor(
    private readonly options: {
      root: string;
      botsRoot?: string;
      now?: () => Date;
      onError?: (error: unknown, what: string) => void;
    },
  ) {
    this.chatsDir = path.join(options.root, "data", "chats");
    this.ledgerDir = path.join(options.root, "data", "ledger");
    this.botsRoot = realDir(options.botsRoot ?? path.join(options.root, "data", "bots"));
  }

  /** The data root from the daemon's env; null on a plain Paseo host (nothing is written). */
  static fromEnv(
    env: NodeJS.ProcessEnv,
    onError?: (error: unknown, what: string) => void,
  ): DataLog | null {
    const root = env.DINOBOT_HOME?.trim();
    if (!root) return null;
    return new DataLog({ root, botsRoot: env.PASEO_BOTS_ROOT?.trim() || undefined, onError });
  }

  private now(): Date {
    return this.options.now?.() ?? new Date();
  }

  botOf(cwd: string | null | undefined): string | null {
    if (!cwd) return null;
    const rel = path.relative(this.botsRoot, realDir(cwd));
    if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) return null;
    const name = rel.split(path.sep)[0]!;
    return name.startsWith(".") ? null : name;
  }

  private state(chat: DataLogChat): ChatState {
    let s = this.chats.get(chat.id);
    if (s) return s;
    s = { seq: 0, pending: null, last: null, metaKey: "" };
    // Continue the chat's numbering and running usage totals from its log (daemon restarts).
    for (const row of readLines(this.logFile(chat.id))) {
      const r = row as { seq?: unknown; kind?: unknown; session?: unknown; usage?: AgentUsage };
      if (typeof r.seq === "number" && r.seq > s.seq) s.seq = r.seq;
      if (r.kind === "turn" && r.usage)
        s.last = merge(
          s.last,
          cumulative(r.usage, typeof r.session === "string" ? r.session : null),
        );
    }
    this.chats.set(chat.id, s);
    return s;
  }

  private logFile(id: string): string {
    return path.join(this.chatsDir, safeId(id), "log.jsonl");
  }

  private guard(what: string, fn: () => void): void {
    try {
      fn();
    } catch (error) {
      this.options.onError?.(error, what);
    }
  }

  private write(chat: DataLogChat, s: ChatState, line: Record<string, unknown>): void {
    const dir = path.join(this.chatsDir, safeId(chat.id));
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    this.writeMeta(chat, s, dir);
    s.seq += 1;
    appendLine(
      path.join(dir, "log.jsonl"),
      JSON.stringify({ v: DATA_LOG_FORMAT, seq: s.seq, ...line }),
      this.checked,
    );
  }

  private writeMeta(chat: DataLogChat, s: ChatState, dir: string): void {
    const meta = {
      v: DATA_LOG_FORMAT,
      id: chat.id,
      title: chat.title ?? null,
      bot: this.botOf(chat.cwd),
      engine: chat.provider,
      model: chat.model ?? null,
      cwd: chat.cwd,
      sessionId: chat.sessionId ?? null,
      createdAt: chat.createdAt ?? null,
    };
    const key = JSON.stringify(meta);
    if (key === s.metaKey) return;
    const file = path.join(dir, "meta.json");
    const tmp = `${file}.tmp-${process.pid}`;
    writeFileSync(tmp, `${JSON.stringify(meta, null, 2)}\n`, { mode: 0o600 });
    renameSync(tmp, file);
    s.metaKey = key;
  }

  private flush(chat: DataLogChat, s: ChatState): void {
    const p = s.pending;
    if (!p) return;
    s.pending = null;
    if (p.text) this.write(chat, s, { ts: p.ts, kind: p.kind, text: p.text });
  }

  /** A live timeline row. Streamed reply parts are joined into one line per message. */
  item(chat: DataLogChat, item: AgentTimelineItem, ts?: string): void {
    this.guard("chat log", () => {
      const s = this.state(chat);
      const at = ts ?? this.now().toISOString();
      if (item.type === "assistant_message" || item.type === "reasoning") {
        const kind = item.type === "assistant_message" ? "assistant" : "reasoning";
        if (s.pending && s.pending.kind !== kind) this.flush(chat, s);
        if (!s.pending) s.pending = { kind, text: "", ts: at };
        s.pending.text += item.text;
        return;
      }
      this.flush(chat, s);
      const line = logLine(item);
      if (line) this.write(chat, s, { ts: at, ...line });
    });
  }

  /**
   * A turn ended. Writes the turn line and, when the engine's running totals moved, one ledger
   * line with the difference (role main).
   */
  turn(chat: DataLogChat, status: TurnStatus, usage?: AgentUsage): void {
    this.guard("chat log turn", () => {
      const s = this.state(chat);
      this.flush(chat, s);
      const ts = this.now().toISOString();
      const session = chat.sessionId ?? null;
      this.write(chat, s, {
        ts,
        kind: "turn",
        status,
        ...(session ? { session } : {}),
        ...(usage ? { usage: pickUsage(usage) } : {}),
      });
      if (!usage) return;
      const now = cumulative(usage, session);
      const d = delta(s.last, now);
      s.last = merge(s.last, now);
      if (!d.input && !d.output && !d.cached && !d.cost) return;
      const line = {
        v: DATA_LOG_FORMAT,
        id: randomUUID(),
        ts,
        chat: chat.id,
        bot: this.botOf(chat.cwd),
        engine: chat.provider,
        model: chat.model ?? null,
        role: "main",
        session,
        input: d.input,
        output: d.output,
        cacheRead: d.cached,
        cacheWrite: 0,
        costUsd: Math.round(d.cost * 1e9) / 1e9,
        source: "daemon",
      };
      mkdirSync(this.ledgerDir, { recursive: true, mode: 0o700 });
      appendLine(
        path.join(this.ledgerDir, `usage-${ts.slice(0, 7)}.jsonl`),
        JSON.stringify(line),
        this.checked,
      );
    });
  }

  /** New complete ledger lines since the last read (the daemon's and OptChat's), into per-chat totals. */
  private refreshLedger(): void {
    let names: string[] = [];
    try {
      names = readdirSync(this.ledgerDir)
        .filter((n) => /^usage-\d{4}-\d{2}(\..+)?\.jsonl$/.test(n))
        .sort();
    } catch {
      return;
    }
    const files = names.map((n) => path.join(this.ledgerDir, n));
    if ([...this.ledgerOffsets.keys()].some((f) => !files.includes(f))) {
      // A file went (a delete emptied it): read all files again.
      this.resetLedger();
      return this.refreshLedger();
    }
    for (const file of files) {
      const from = this.ledgerOffsets.get(file) ?? 0;
      let size = 0;
      try {
        size = statSync(file).size;
      } catch {
        continue;
      }
      if (size < from) {
        // Rewritten (a delete removed lines): read all files again.
        this.resetLedger();
        return this.refreshLedger();
      }
      if (size === from) continue;
      const fd = openSync(file, "r");
      const buf = Buffer.alloc(size - from);
      try {
        readSync(fd, buf, 0, buf.length, from);
      } finally {
        closeSync(fd);
      }
      const end = buf.lastIndexOf(0x0a);
      if (end < 0) continue;
      for (const line of buf.subarray(0, end).toString("utf8").split("\n"))
        this.countLedgerLine(line);
      this.ledgerOffsets.set(file, from + end + 1);
    }
  }

  private resetLedger(): void {
    this.ledgerOffsets.clear();
    this.ledgerCost.clear();
    this.ledgerIds.clear();
  }

  /** Adds one ledger line to its chat's total; a repeated id (a restored export) counts once. */
  private countLedgerLine(line: string): void {
    if (!line.trim()) return;
    let r: { id?: unknown; chat?: unknown; costUsd?: unknown };
    try {
      r = JSON.parse(line) as typeof r;
    } catch {
      return; // skipped, as readers do
    }
    if (typeof r.chat !== "string") return;
    if (typeof r.id === "string") {
      if (this.ledgerIds.has(r.id)) return;
      this.ledgerIds.add(r.id);
    }
    this.ledgerCost.set(r.chat, (this.ledgerCost.get(r.chat) ?? 0) + num(r.costUsd));
  }

  /**
   * The chat's cost for the app: its ledger lines plus what the engine reported since the last
   * line (a turn in progress). Undefined when there is nothing to show.
   */
  meterCost(chat: DataLogChat, usage: AgentUsage | undefined): number | undefined {
    try {
      this.refreshLedger();
      const s = this.state(chat);
      const recorded = this.ledgerCost.get(chat.id) ?? 0;
      const unrecorded = usage ? delta(s.last, cumulative(usage, chat.sessionId ?? null)).cost : 0;
      const total = recorded + unrecorded;
      if (!total && usage?.totalCostUsd === undefined) return undefined;
      return Math.round(total * 1e6) / 1e6;
    } catch (error) {
      this.options.onError?.(error, "usage ledger");
      return usage?.totalCostUsd;
    }
  }

  /** Forgets a chat's in-memory state (its files stay; `dinobot data delete` erases them). */
  forget(chatId: string): void {
    this.chats.delete(chatId);
  }

  /** For tests: whether a chat has a log. */
  hasLog(chatId: string): boolean {
    return existsSync(this.logFile(chatId));
  }
}

type LogLine = Record<string, unknown>;

function userLine(item: Extract<AgentTimelineItem, { type: "user_message" }>): LogLine {
  const line: LogLine = { kind: "user", text: item.text };
  if (item.images?.length) {
    line.images = item.images.map((im) => ({
      id: im.id,
      mimeType: im.mimeType,
      ...(im.fileName ? { fileName: im.fileName } : {}),
    }));
  }
  if (item.files?.length) {
    line.files = item.files.map((f) => ({
      fileName: f.fileName,
      mimeType: f.mimeType,
      size: f.size,
      path: f.path,
    }));
  }
  return line;
}

function toolLine(item: Extract<AgentTimelineItem, { type: "tool_call" }>): LogLine | null {
  if (item.status === "running") return null;
  const line: LogLine = { kind: "tool", callId: item.callId, name: item.name, status: item.status };
  if (item.status === "failed" && item.error != null) {
    line.error = typeof item.error === "string" ? item.error : JSON.stringify(item.error);
  }
  if (item.images?.length) {
    line.images = item.images.map((im) => ({ id: im.id, mimeType: im.mimeType }));
  }
  return line;
}

function compactionLine(item: Extract<AgentTimelineItem, { type: "compaction" }>): LogLine | null {
  if (item.status !== "completed") return null;
  const line: LogLine = { kind: "compaction" };
  if (item.trigger) line.trigger = item.trigger;
  if (typeof item.preTokens === "number") line.preTokens = item.preTokens;
  return line;
}

/** The log line for a timeline row other than reply text; null for rows that are views (todo lists, plugin rows). */
function logLine(item: AgentTimelineItem): LogLine | null {
  switch (item.type) {
    case "user_message":
      return userLine(item);
    case "tool_call":
      return toolLine(item);
    case "error":
      return { kind: "error", message: item.message };
    case "notification":
      return { kind: "notice", level: item.level, message: item.message };
    case "compaction":
      return compactionLine(item);
    default:
      return null;
  }
}

function safeId(id: string): string {
  if (!/^[A-Za-z0-9._-]+$/.test(id) || id === "." || id === "..")
    throw new Error(`unsafe chat id: ${id}`);
  return id;
}

function pickUsage(u: AgentUsage): AgentUsage {
  const out: AgentUsage = {};
  for (const k of ["inputTokens", "cachedInputTokens", "outputTokens", "totalCostUsd"] as const) {
    if (typeof u[k] === "number" && Number.isFinite(u[k])) out[k] = u[k];
  }
  return out;
}

function cumulative(u: AgentUsage, session: string | null): Cumulative {
  const pick = (n: unknown): number | null =>
    typeof n === "number" && Number.isFinite(n) ? n : null;
  return {
    session,
    input: pick(u.inputTokens),
    cached: pick(u.cachedInputTokens),
    output: pick(u.outputTokens),
    cost: pick(u.totalCostUsd),
  };
}

const FIELDS = ["input", "cached", "output", "cost"] as const;

/**
 * What a turn added. Engines report running totals for their session; a new session (or a total
 * that went down: the engine restarted its count) starts from zero. A total the engine left out
 * adds nothing and keeps the last known value.
 */
function delta(prev: Cumulative | null, now: Cumulative): Totals {
  const fresh =
    !prev ||
    prev.session !== now.session ||
    FIELDS.some((k) => now[k] !== null && prev[k] !== null && now[k]! < prev[k]!);
  const out: Totals = { input: 0, cached: 0, output: 0, cost: 0 };
  for (const k of FIELDS) {
    const v = now[k];
    if (v === null) continue;
    const base = fresh ? 0 : (prev![k] ?? 0);
    out[k] = Math.max(0, v - base);
  }
  return out;
}

/** The running totals after a turn: fields the engine left out keep their last value. */
function merge(prev: Cumulative | null, now: Cumulative): Cumulative {
  if (!prev || prev.session !== now.session) return now;
  const out = { ...now };
  for (const k of FIELDS) if (out[k] === null) out[k] = prev[k];
  return out;
}
