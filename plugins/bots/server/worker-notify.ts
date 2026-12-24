/**
 * Worker notifier: one system DM to a bot about a worker it launched that is stuck without
 * reporting, so the bot does not wait on a worker that will never report. Public plugin, on by
 * default (setting `workerNotify: false` turns it off). It replaces fleet-overlay's private
 * stall-watch add-on (stalled only); a stall that add-on already sent (its `stalls.jsonl`) is not
 * sent again.
 *
 * Conditions, for registered workers (launch registry) whose latest launch is not done and not expired:
 *   blocked  herdr shows it blocked (a prompt: permission, question) for BLOCKED_MS or more; the DM
 *            carries the last PANE_TAIL_LINES lines of its pane.
 *   idle     idle past the grace period, no report, no error (neutral: "stopped without reporting;
 *            last message: …").
 *   stalled  stopped on an error (server/workers.ts resolveWorker); 401 → sign in again, 429 → the
 *            reset time when the error gives one. A new error after a resume is a new stall.
 *   gone     its agent is no longer in herdr and it never reported; the DM gives the resume command.
 *   stalled, background: a Claude Code worker waiting on its own background task past the cap
 *            (launch minutes, else 30): "background job running <N> min: <command>". Unlike the
 *            others it is sent again while the job still runs (a new DM each time, at most
 *            MAX_ATTEMPTS per task): the first repeat after the cap or REPEAT_MIN_MS, whichever is
 *            longer, each next one after twice the gap before it.
 * blocked/idle/gone only without a report since the launch (a report, also `--status blocked`, means
 * its bot already heard from it). Launches from well before the notifier's first run get no
 * blocked/idle/gone DM (no flood of old workers on install).
 *
 * A report the worker's bot-dm could not deliver (kept in its outbox as `failed`) is sent from here (redeliver).
 *
 * Once only, per (worker, launch id, condition): claimed in `$XDG_STATE_HOME/bot-dm/worker-notices.jsonl`
 * with a DM id *before* sending, and the send reuses that id (`bot-dm --id`), so a retry after a
 * failed or interrupted send is dropped as a duplicate if the first one did land. A failed send is
 * retried at most MAX_ATTEMPTS times, RETRY_MS apart.
 *
 *   {"v":1,"type":"start","ts":"…"}                                                          first run
 *   {"v":1,"type":"notice","ts":"…","key":"…","worker":"…","bot":"…","condition":"…","dm":"<ulid>"}  claim / attempt
 *   {"v":1,"type":"notice-sent","ts":"…","key":"…","dm":"<ulid>"}                            delivered
 *
 * Sent with bot-dm as the system sender `worker:stall-watch`, kind info: a bot DM only (no push to
 * the user's phone), with the system-nudge line, no reply needed.
 *
 * When to look: herdr `events.subscribe` on the bots' herdr instance (HerdrInstance.env, never
 * another server) for `pane.agent_status_changed` on the watched workers' panes plus `pane.exited`,
 * `pane.closed`, `tab.closed` and `workspace.closed` (herdr 0.9 sends no pane.closed when a whole
 * tab closes); each event triggers a check. Without a subscription (herdr down, restarted,
 * or an older herdr), a check every TICK_MS, and each tick tries to subscribe again.
 */
import { execFile } from "node:child_process";
import { statSync } from "node:fs";
import { createConnection, type Socket } from "node:net";
import { join } from "node:path";
import { linesFromEnd, tailLines } from "./tail.ts";
import {
  GRACE_MS,
  MAX_AGE_MS,
  appendJsonl,
  findAgent,
  lastReport,
  undeliveredReports,
  latestLaunches,
  launchStart,
  readRegistry,
  resolveWorker,
  stateRoot,
  type HerdrAgent,
  type LaunchRecord,
  type WorkerView,
} from "./workers.ts";
import { sessionPath, type ErrorReader, type StallError } from "./worker-errors.ts";
import { BG_CAP_DEFAULT_MIN } from "./worker-bg-task.ts";
import { isRateLimit } from "./limits.ts";
import { ulid, type DmSend } from "./bot-dm-send.ts";

export const NOTIFY_SENDER = "worker:stall-watch";
export const BLOCKED_MS = 60 * 1000;
export const TICK_MS = 30 * 1000;
/** While subscribed, a full check at least this often anyway. */
export const SAFETY_MS = 5 * 60 * 1000;
export const RETRY_MS = 5 * 60 * 1000;
export const MAX_ATTEMPTS = 3;
/** A background job past its cap: the shortest gap to the first repeat. */
export const REPEAT_MIN_MS = 30 * 60 * 1000;
/** Launches this long before the notifier's first run count as old (no blocked/idle/gone DM). */
export const PREEXISTING_MS = 30 * 60 * 1000;
export const PANE_TAIL_LINES = 15;
const NOTICES_TAIL_BYTES = 512 * 1024;
const MAX_LAST_CHARS = 400;

export type Condition = "blocked" | "idle" | "stalled" | "gone";

export const defaultNoticesPath = (env: NodeJS.ProcessEnv = process.env) => join(stateRoot(env), "worker-notices.jsonl");
/** fleet-overlay stall-watch's record of sent stalls. */
export const legacyStallsPath = (env: NodeJS.ProcessEnv = process.env) => join(stateRoot(env), "stalls.jsonl");

type Start = { v: 1; type: "start"; ts: string };
type Claim = { v: 1; type: "notice"; ts: string; key: string; worker: string; bot: string; condition: Condition; dm: string };
type Sent = { v: 1; type: "notice-sent"; ts: string; key: string; dm: string };
/** stalls.jsonl (fleet-overlay): `stall` claims and `stall-sent`. */
type LegacySent = { type: "stall-sent"; key: string };
type NoticeRecord = Start | Claim | Sent | LegacySent;

function parseNotice(line: string): NoticeRecord | null {
  try {
    const r = JSON.parse(line);
    if (r?.v !== 1 || typeof r.ts !== "string") return null;
    if (r.type === "start") return r;
    if (typeof r.key !== "string" || typeof r.dm !== "string") return null;
    if (r.type === "notice" && typeof r.worker === "string" && typeof r.bot === "string") return r;
    if (r.type === "notice-sent" || r.type === "stall-sent") return r;
  } catch {
    // skip damaged lines
  }
  return null;
}

/** (worker, launch id, condition); a launch without an id (older launch.sh) goes by its start time. Stalls add the error time. */
export function noticeKey(view: Pick<WorkerView, "worker" | "since"> & { launchId?: string | null }, condition: Condition, errorAt?: string | null): string {
  const base = `${view.worker}|${view.launchId ?? view.since ?? "-"}|${condition}`;
  return condition === "stalled" ? `${base}|${errorAt ?? "-"}` : base;
}

const clip = (text: string, max = MAX_LAST_CHARS) => {
  const one = text.replace(/\s+/g, " ").trim();
  return one.length > max ? `${one.slice(0, max - 1)}…` : one;
};

const textOf = (content: unknown): string =>
  typeof content === "string"
    ? content
    : Array.isArray(content)
      ? content.map((part) => (part?.type === "text" && typeof part.text === "string" ? part.text : "")).join(" ")
      : "";

/** The last assistant text in a pi session or Claude Code transcript (main thread), clipped; null if none. */
export async function lastAssistantText(path: string): Promise<string | null> {
  try {
    for await (const line of linesFromEnd(path)) {
      let entry: any;
      try {
        entry = JSON.parse(line);
      } catch {
        continue; // skip damaged lines
      }
      const message =
        entry?.type === "message" && entry.message?.role === "assistant"
          ? entry.message
          : entry?.type === "assistant" && entry.isSidechain !== true
            ? entry.message
            : null;
      const text = message ? textOf(message.content).trim() : "";
      if (text) return clip(text);
    }
  } catch {
    // unreadable
  }
  return null;
}

/** What to tell the bot about an error: 401 → sign in again; 429 → when it resets. Null otherwise. */
export function stalledHint(message: string): string | null {
  if (/\b401\b|unauthori[sz]ed|authentication|invalid (?:x-)?api.?key|oauth token|not logged in|login expired|run \/login|please (?:log|sign) ?in/i.test(message)) {
    return "The engine's sign-in was refused: it needs to sign in again (ask your user if you cannot) before you resume it.";
  }
  if (/\b429\b|rate.?limit|usage limit|too many requests|quota/i.test(message)) {
    const reset = /\b((?:resets?|try again|retry(?: again)?)(?: at| in| after)\s+[^.;,\n]{1,60})/i.exec(message);
    return reset
      ? `Rate limited: ${reset[1]!.trim()}. Resume it after that.`
      : "Rate limited; reset time unknown: resume it later.";
  }
  return null;
}

const where = (view: Pick<WorkerView, "pane">) => (view.pane ? ` (herdr pane ${view.pane})` : "");
const closeIt = (worker: string) => `or, if you no longer need it, \`bot-worker done ${worker}\``;

export function blockedMessage(view: WorkerView, paneTail: string): string {
  return [
    `Your herdr worker ${view.worker}${where(view)} has been waiting on a prompt for over a minute without reporting. Last lines of its pane:`,
    "",
    paneTail || "(pane unreadable)",
    "",
    `Read it with \`herdr agent read ${view.worker}\` and answer it, ${closeIt(view.worker)}.`,
  ].join("\n");
}

export function idleMessage(view: WorkerView, last: string | null): string {
  return [
    `Your herdr worker ${view.worker}${where(view)} stopped without reporting; last message: ${last ? `"${last}"` : "(none found)"}.`,
    `It is idle and has not sent a report or been marked done.`,
    `Read it with \`herdr agent read ${view.worker}\`, then prompt it (\`herdr agent prompt ${view.worker} "…"\`), ${closeIt(view.worker)}.`,
  ].join("\n");
}

/** A Claude Code worker whose background task has run past its cap (server/worker-bg-task.ts). */
export function backgroundMessage(view: WorkerView): string {
  return [
    view.error?.message ?? "background job running: (command unknown)",
    `Your herdr worker ${view.worker}${where(view)} is waiting on that background job and has not reported. ` +
      `Check it with \`herdr agent read ${view.worker}\`; if the job hangs, tell the worker to stop it (\`herdr agent prompt ${view.worker} "…"\`), ${closeIt(view.worker)}.`,
  ].join("\n");
}

/** `resumesAt`: the daemon resumes this rate-limited worker itself then (server/limits.ts); the bot need not. */
export function stalledMessage(view: WorkerView, resumesAt: string | null = null): string {
  const when = view.error?.at ? ` at ${view.error.at.replace(/\.\d+Z$/, "Z")}` : "";
  const error = view.error ? `"${view.error.message}"` : "an error";
  if (resumesAt) {
    return [
      `Your herdr worker ${view.worker}${where(view)} stopped on a rate limit${when}: ${error}.`,
      `DinoBot resumes it automatically when the limit resets (about ${resumesAt.replace(/\.\d+Z$/, "Z")}); you need not prompt it. ` +
        `Check it later with \`herdr agent read ${view.worker}\`, ${closeIt(view.worker)}.`,
    ].join("\n");
  }
  const hint = view.error ? stalledHint(view.error.message) : null;
  return [
    `Your herdr worker ${view.worker}${where(view)} stopped on an error${when} without reporting: ${error}.`,
    ...(hint ? [hint] : []),
    `It counts as stalled, not finished. Check it with \`herdr agent read ${view.worker}\` and resume it ` +
      `(\`herdr agent prompt ${view.worker} "…"\`), ${closeIt(view.worker)}.`,
  ].join("\n");
}

/** How to start a gone worker again on its own session (workers skill §7 for pi, §9 for Claude Code, §10 for agy). */
export function resumeCommand(launch: Pick<LaunchRecord, "worker" | "engine" | "sessionId" | "session">): string {
  const w = launch.worker;
  if (launch.engine === "cc" && launch.sessionId) {
    return `herdr agent start ${w} --kind claude --pane <pane> --timeout 60000 -- --resume ${launch.sessionId} <the other flags from the workers skill §9>`;
  }
  if (launch.engine === "agy") {
    return launch.sessionId
      ? `herdr agent start ${w} --kind agy --pane <pane> --timeout 60000 -- --conversation ${launch.sessionId} --model gemini-4-neon-high --dangerously-skip-permissions`
      : "launch.sh --engine agy on the brief again (workers skill §2): no agy conversation id was recorded at launch, so it cannot resume by id";
  }
  if (launch.engine === "codex") {
    return launch.sessionId
      ? `herdr agent start ${w} --kind codex --pane <pane> --timeout 60000 -- resume ${launch.sessionId} --dangerously-bypass-approvals-and-sandbox`
      : "launch.sh --engine codex on the brief again (workers skill §2): no codex session id was recorded at launch, so it cannot resume by id";
  }
  if (launch.sessionId) {
    return `herdr agent start ${w} --kind pi --pane <pane> --timeout 60000 -- --model "<worker model>" <skill flags> --session-id ${launch.sessionId} --name ${w}`;
  }
  return `the workers skill §7 recovery, with the session id from its launch info${launch.session ? ` (session file ${launch.session})` : ""}`;
}

export function goneMessage(view: WorkerView, launch: LaunchRecord): string {
  return [
    `Your herdr worker ${view.worker}${where(view)} is gone: its agent is no longer in herdr, and it never reported, so its work may be unfinished.`,
    `To resume it, open a pane${launch.cwd ? ` in ${launch.cwd}` : " in its folder"} and run: ${resumeCommand(launch)}`,
    `then re-prompt it; ${closeIt(view.worker)}.`,
  ].join("\n");
}

/** TUI chrome: rules and boxes, the input prompt, status and mode lines. */
const CHROME_RE = /^\s*(?:[─━│┃╭╮╰╯┌┐└┘├┤┬┴┼═\-_\s]+|[❯›>]\s*.*|⏵.*|\?\s+for shortcuts.*)$/;

/**
 * The agent's last message from its pane, for workers without a readable session file: Claude
 * Code's last `●` block (to the next blank or chrome line), else the last lines that are not chrome.
 */
export function paneLastMessage(text: string): string | null {
  const lines = text.split("\n").map((l) => l.replace(/\s+$/, ""));
  let start = -1;
  for (let i = lines.length - 1; i >= 0; i--) {
    if (/^\s*● /.test(lines[i]!)) {
      start = i;
      break;
    }
  }
  if (start >= 0) {
    const block = [lines[start]!.replace(/^\s*● /, "")];
    for (let i = start + 1; i < lines.length && lines[i]!.trim() && !CHROME_RE.test(lines[i]!); i++) block.push(lines[i]!);
    return clip(block.join(" ")) || null;
  }
  return clip(lines.filter((l) => l.trim() && !CHROME_RE.test(l)).slice(-3).join(" ")) || null;
}

const nonEmptyTail = (text: string, n: number) =>
  text
    .split("\n")
    .map((l) => l.replace(/\s+$/, ""))
    .filter((l) => l.trim())
    .slice(-n)
    .join("\n");

export interface WorkerNotifierOptions {
  registryPath: string;
  workersRoot: string;
  noticesPath: string;
  /** Older records of sent stalls (fleet-overlay stalls.jsonl). */
  legacyPaths?: string[];
  listHerdr: () => Promise<HerdrAgent[]>;
  readError: ErrorReader;
  /** Last `lines` lines of a pane (`herdr agent read`). */
  readPane: (pane: string, lines: number) => Promise<string>;
  send: DmSend;
  /** Sends a report the worker could not deliver itself, as that worker (same id: bot-dm drops duplicates). */
  deliver?: (worker: string, dm: Parameters<DmSend>[0]) => Promise<boolean>;
  /** Bot of a launching Paseo agent, for launches that name no bot. */
  ownerOf?: (agentId: string) => Promise<string | null> | string | null;
  /**
   * Rate-limit auto-resume (server/limits.ts): a worker stalled on a 429 is recorded (`Limits.hit`, idempotent per
   * error) and resumed by the daemon when the limit resets. -> when that is, or null (not taken: no error time).
   * Absent (DINOBOT_AUTO_RESUME=0): the bot is told to resume it itself, as before.
   */
  rateLimited?: (launch: LaunchRecord, error: StallError) => Promise<string | null>;
  now?: () => number;
}

export type CheckResult = {
  /** Panes of the watched workers (subscribe to their status changes). */
  panes: string[];
  /** When a check is next due regardless of herdr events (blocked 60 s, grace end, a busy turn), or null. */
  nextAt: number | null;
  /** herdr was readable. */
  herdr: boolean;
};

type Candidate = { key: string; condition: Condition; worker: string; launch: LaunchRecord; view: WorkerView; agent: HerdrAgent | null };

export class WorkerNotifier {
  private readonly o: WorkerNotifierOptions;
  private readonly now: () => number;
  /** First time each launch was seen blocked by herdr (in memory: a reload starts the 60 s again). */
  private readonly blockedSince = new Map<string, number>();
  private readonly inflight = new Set<string>();
  /** Rate-limited workers the daemon resumes itself: when (server/limits.ts). */
  private readonly pausedUntil = new Map<string, string>();

  constructor(options: WorkerNotifierOptions) {
    this.o = options;
    this.now = options.now ?? Date.now;
  }

  private async records(): Promise<NoticeRecord[]> {
    const paths = [this.o.noticesPath, ...(this.o.legacyPaths ?? [])];
    const all = await Promise.all(paths.map((p) => tailLines(p, NOTICES_TAIL_BYTES).catch(() => [] as string[])));
    return all.flat().map(parseNotice).filter((r) => r !== null);
  }

  /** Look at every watched worker and DM about the ones newly stuck. Never throws. */
  async check(): Promise<CheckResult> {
    const now = this.now();
    let agents: HerdrAgent[];
    try {
      agents = await this.o.listHerdr();
    } catch {
      return { panes: [], nextAt: null, herdr: false };
    }
    const registry = await readRegistry(this.o.registryPath).catch(() => []);
    const records = await this.records();
    let firstRun = records.find((r): r is Start => r.type === "start");
    if (!firstRun) {
      firstRun = { v: 1, type: "start", ts: new Date(now).toISOString() };
      try {
        appendJsonl(this.o.noticesPath, firstRun);
      } catch {
        return { panes: [], nextAt: null, herdr: true }; // cannot record anything: send nothing
      }
    }
    const oldBefore = Date.parse(firstRun.ts) - PREEXISTING_MS;
    const panes = new Set<string>();
    let nextAt: number | null = null;
    const due = (at: number) => (nextAt = nextAt === null ? at : Math.min(nextAt, at));
    const todo: Candidate[] = [];
    const seen = new Set<string>();
    for (const { launch, doneAt } of latestLaunches(registry)) {
      const since = launchStart(launch);
      if (doneAt !== null || now - since > MAX_AGE_MS) continue;
      const retryAt = await this.redeliver(launch.worker, since);
      if (retryAt !== null) due(retryAt);
      const report = await lastReport(this.o.workersRoot, launch.worker).catch(() => null);
      const view = await resolveWorker(launch, {
        now,
        doneAt,
        reportAt: report?.at ?? null,
        reportStatus: report?.status ?? null,
        agents,
        readError: this.o.readError,
      });
      const agent = findAgent(launch, agents);
      if (agent) panes.add(agent.pane_id);
      const reported = report !== null && report.at >= since;
      const watchNew = since >= oldBefore && !reported;
      const lk = `${launch.worker}|${launch.id ?? view.since}`;
      seen.add(lk);
      const add = (condition: Condition, errorAt?: string | null) =>
        todo.push({ key: noticeKey(view, condition, errorAt), condition, worker: launch.worker, launch, view, agent });
      if (view.state === "blocked" && !view.waiting) {
        const first = this.blockedSince.get(lk) ?? now;
        this.blockedSince.set(lk, first);
        if (watchNew) {
          if (now - first >= BLOCKED_MS) add("blocked");
          else due(first + BLOCKED_MS);
        }
      } else {
        this.blockedSince.delete(lk);
      }
      if (view.state === "stalled") {
        if (!view.background && view.error && isRateLimit(view.error.message) && this.o.rateLimited) {
          const until = await this.o.rateLimited(launch, view.error).catch(() => null);
          if (until) this.pausedUntil.set(lk, until);
        }
        add("stalled", view.background ? `bg:${view.background.id}` : (view.error?.at ?? null));
        if (view.background) due(now + TICK_MS); // see it end, or a repeat fall due
      }
      else if (view.reason === "idle" && watchNew) add("idle");
      else if (view.reason === "gone" && watchNew) add("gone");
      else if (view.state === "running" && agent && (agent.agent_status === "idle" || agent.agent_status === "done")) {
        // Within grace, Claude Code busy, or waiting on a background task (cap) while herdr shows idle:
        // herdr will send no event when that changes.
        due(now - since < GRACE_MS ? since + GRACE_MS : now + TICK_MS);
      }
    }
    for (const lk of this.blockedSince.keys()) if (!seen.has(lk)) this.blockedSince.delete(lk);
    await this.sendAll(todo, records);
    return { panes: [...panes].sort(), nextAt, herdr: true };
  }

  /** Last redelivery per DM id, for a bot-dm that fails without recording it. */
  private readonly redelivered = new Map<string, number>();

  /**
   * Reports the worker's own bot-dm could not deliver (it was refused by the daemon, or could not reach it) are sent
   * from here, RETRY_MS after each failure. bot-dm records the outcome in the outbox. -> when the next try is due.
   */
  private async redeliver(worker: string, since: number): Promise<number | null> {
    if (!this.o.deliver) return null;
    let next: number | null = null;
    for (const { id, to, body, failedAt } of await undeliveredReports(this.o.workersRoot, worker, since).catch(() => [])) {
      let at = Math.max(failedAt, this.redelivered.get(id) ?? 0) + RETRY_MS;
      if (at <= this.now()) {
        this.redelivered.set(id, this.now());
        if (await this.o.deliver(worker, { to, id, text: body }).catch(() => false)) continue;
        at = this.now() + RETRY_MS;
      }
      next = next === null ? at : Math.min(next, at);
    }
    return next;
  }

  private legacyKey(c: Candidate): string | null {
    return c.condition === "stalled" ? `${c.worker}|${c.launch.ts}|${c.view.error?.at ?? "-"}` : null;
  }

  private async sendAll(candidates: Candidate[], records: NoticeRecord[]): Promise<void> {
    const todo = candidates.filter((c) => !this.inflight.has(c.key));
    for (const c of todo) this.inflight.add(c.key);
    try {
      for (const c of todo) {
        const legacy = this.legacyKey(c);
        // A background-job stall is repeated (new DM each time), the gap doubling; the rest are sent once.
        const repeats = c.view.background !== undefined;
        const sents = records.filter((r): r is Sent => r.type === "notice-sent" && r.key === c.key);
        const sentDms = new Set(sents.map((r) => r.dm));
        if (!repeats && (sentDms.size > 0 || records.some((r) => r.type === "stall-sent" && legacy !== null && r.key === legacy))) continue;
        const claims = records.filter((r): r is Claim => r.type === "notice" && r.key === c.key);
        // Retry an unsent DM with its id (bot-dm drops a duplicate); a repeat after a delivered one is a new DM.
        const tries = claims.filter((r) => !sentDms.has(r.dm));
        if (tries.length >= MAX_ATTEMPTS || sentDms.size >= MAX_ATTEMPTS) continue;
        const now = this.now();
        const lastTry = tries.at(-1);
        if (lastTry && now - Date.parse(lastTry.ts) < RETRY_MS) continue;
        if (!lastTry && sents.length > 0) {
          const first = Math.max((c.launch.minutes ?? BG_CAP_DEFAULT_MIN) * 60_000, REPEAT_MIN_MS);
          if (now - Date.parse(sents.at(-1)!.ts) < first * 2 ** (sentDms.size - 1)) continue;
        }
        const bot = c.launch.bot ?? (c.launch.agent && this.o.ownerOf ? await Promise.resolve(this.o.ownerOf(c.launch.agent)).catch(() => null) : null);
        if (!bot) continue;
        const text = await this.message(c).catch(() => null);
        if (!text) continue;
        const dm = lastTry?.dm ?? ulid(now);
        try {
          const claim: Claim = { v: 1, type: "notice", ts: new Date(now).toISOString(), key: c.key, worker: c.worker, bot, condition: c.condition, dm };
          appendJsonl(this.o.noticesPath, claim);
        } catch {
          continue; // cannot claim: do not send (it could not be recorded as sent either)
        }
        const ok = await this.o.send({ to: bot, id: dm, text }).catch(() => false);
        if (ok) {
          try {
            const sent: Sent = { v: 1, type: "notice-sent", ts: new Date(this.now()).toISOString(), key: c.key, dm };
            appendJsonl(this.o.noticesPath, sent);
          } catch {
            // the next attempt reuses the id; bot-dm reports it as a duplicate
          }
        }
      }
    } finally {
      for (const c of todo) this.inflight.delete(c.key);
    }
  }

  private async message(c: Candidate): Promise<string> {
    const pane = c.agent?.pane_id ?? c.view.pane;
    const readTail = async (n: number) => (pane ? nonEmptyTail(await this.o.readPane(pane, n * 2).catch(() => ""), n) : "");
    switch (c.condition) {
      case "blocked":
        return blockedMessage(c.view, await readTail(PANE_TAIL_LINES));
      case "idle": {
        const path = c.agent ? sessionPath(c.agent, c.launch.session ?? null) : null;
        const fromPane = async () => (pane ? paneLastMessage(await this.o.readPane(pane, 60).catch(() => "")) : null);
        const last = (path ? await lastAssistantText(path) : null) ?? (await fromPane());
        return idleMessage(c.view, last);
      }
      case "stalled":
        return c.view.background ? backgroundMessage(c.view) : stalledMessage(c.view, this.pausedUntil.get(`${c.launch.worker}|${c.launch.id ?? c.view.since}`) ?? null);
      case "gone":
        return goneMessage(c.view, c.launch);
    }
  }
}

/** `herdr agent read <pane> --source recent --lines N` on a herdr instance (env: HerdrInstance.env). */
export function herdrPaneReader(env: NodeJS.ProcessEnv = process.env): (pane: string, lines: number) => Promise<string> {
  const bin = env.PASEO_BOTS_HERDR || "herdr";
  return (pane, lines) =>
    new Promise((resolve, reject) =>
      execFile(bin, ["agent", "read", pane, "--source", "recent", "--lines", String(lines)], { env, timeout: 3000, maxBuffer: 4 * 1024 * 1024 }, (error, stdout) =>
        error ? reject(error) : resolve(stdout),
      ),
    );
}

const defaultRun = (bin: string, args: string[], env: NodeJS.ProcessEnv) =>
  new Promise<string>((resolve, reject) =>
    execFile(bin, args, { env, timeout: 5000, maxBuffer: 1024 * 1024 }, (error, stdout) => (error ? reject(error) : resolve(stdout))),
  );

/**
 * The socket of the herdr server `env` points at (HerdrInstance.env): HERDR_SOCKET_PATH (the
 * user's server from inside a pane; herdrEnv drops it when a session is named), else the session
 * named by HERDR_SESSION, else the default session, from `herdr session list --json`. Null if none.
 */
export async function herdrSocketPath(
  env: NodeJS.ProcessEnv,
  run: (bin: string, args: string[], env: NodeJS.ProcessEnv) => Promise<string> = defaultRun,
): Promise<string | null> {
  if (env.HERDR_SOCKET_PATH) return env.HERDR_SOCKET_PATH;
  try {
    const parsed = JSON.parse(await run(env.PASEO_BOTS_HERDR || "herdr", ["session", "list", "--json"], env));
    const sessions: any[] = Array.isArray(parsed?.sessions) ? parsed.sessions : [];
    const found = env.HERDR_SESSION ? sessions.find((s) => s?.name === env.HERDR_SESSION) : sessions.find((s) => s?.default === true);
    return typeof found?.socket_path === "string" ? found.socket_path : null;
  } catch {
    return null;
  }
}

export type HerdrEvent = { event: string; data?: any };

export interface HerdrEventWatchOptions {
  socketPath: () => Promise<string | null>;
  onEvent: (event: HerdrEvent) => void;
  /** Called when a live subscription ends (herdr stopped or restarted). */
  onClose?: () => void;
  timeoutMs?: number;
}

const samePanes = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every((p, i) => p === b[i]);

/**
 * One herdr `events.subscribe` connection: `pane.agent_status_changed` per watched pane (herdr
 * requires a pane id for it; one missing pane fails the whole request, so that pane is dropped and
 * the rest subscribed again) plus `pane.exited`, `pane.closed`, `tab.closed` and `workspace.closed`.
 */
export class HerdrEventWatch {
  private current: { socket: Socket; panes: string[] } | null = null;
  private pending: Promise<boolean> | null = null;
  private stopped = false;
  private seq = 0;

  constructor(private readonly o: HerdrEventWatchOptions) {}

  get subscribed(): boolean {
    return this.current !== null;
  }

  /** Subscribe for these panes unless already subscribed for exactly them. True when subscribed. */
  async watch(panes: readonly string[]): Promise<boolean> {
    const want = [...new Set(panes)].sort();
    while (this.pending) await this.pending.catch(() => {});
    if (this.stopped) return false;
    if (this.current && samePanes(this.current.panes, want)) return true;
    this.pending = this.subscribe(want).finally(() => (this.pending = null));
    return this.pending;
  }

  stop(): void {
    this.stopped = true;
    const cur = this.current;
    this.current = null;
    cur?.socket.destroy();
  }

  private async subscribe(panes: string[]): Promise<boolean> {
    const path = await this.o.socketPath().catch(() => null);
    if (!path) return false;
    let want = panes;
    for (let attempt = 0; attempt <= panes.length; attempt++) {
      const result = await this.open(path, want);
      if (result === "failed") return false;
      if (typeof result === "number") {
        want = want.filter((_, i) => i !== result);
        continue;
      }
      if (result === "missing-pane") {
        want = [];
        continue;
      }
      if (this.stopped) {
        result.destroy();
        return false;
      }
      const old = this.current;
      this.current = { socket: result, panes: want };
      old?.socket.destroy();
      return true;
    }
    return false;
  }

  /** Connects and subscribes. A socket when started; the index of a missing pane; or failed. */
  private open(path: string, panes: string[]): Promise<Socket | number | "missing-pane" | "failed"> {
    const id = `worker-notify-${++this.seq}`;
    const subscriptions = [
      ...panes.map((pane_id) => ({ type: "pane.agent_status_changed", pane_id })),
      { type: "pane.exited" },
      { type: "pane.closed" },
      // Closing a whole tab or workspace (how workers are usually closed) sends no pane.closed.
      { type: "tab.closed" },
      { type: "workspace.closed" },
    ];
    return new Promise((resolve) => {
      let started = false;
      let settled = false;
      const settle = (v: Socket | number | "missing-pane" | "failed") => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (v === "failed" || typeof v === "number" || v === "missing-pane") socket.destroy();
        resolve(v);
      };
      const socket = createConnection(path);
      const timer = setTimeout(() => settle("failed"), this.o.timeoutMs ?? 3000);
      let buf = "";
      socket.setEncoding("utf8");
      socket.on("connect", () => socket.write(JSON.stringify({ id, method: "events.subscribe", params: { subscriptions } }) + "\n"));
      socket.on("data", (chunk: string) => {
        buf += chunk;
        let i;
        while ((i = buf.indexOf("\n")) >= 0) {
          const line = buf.slice(0, i).trim();
          buf = buf.slice(i + 1);
          if (!line) continue;
          let msg: any;
          try {
            msg = JSON.parse(line);
          } catch {
            continue;
          }
          if (!started) {
            if (typeof msg?.id === "string" && msg.id.startsWith(id)) {
              if (msg.result?.type === "subscription_started") {
                started = true;
                settle(socket);
              } else if (msg.error?.code === "pane_not_found") {
                const index = /:sub:(\d+):/.exec(msg.id);
                const n = index ? Number(index[1]) : NaN;
                settle(Number.isInteger(n) && n < panes.length ? n : "missing-pane");
              } else {
                settle("failed");
              }
            }
            continue;
          }
          if (typeof msg?.event === "string") {
            try {
              this.o.onEvent(msg as HerdrEvent);
            } catch {
              // a listener error must not end the subscription
            }
          }
        }
      });
      socket.on("error", () => settle("failed"));
      socket.on("close", () => {
        settle("failed");
        if (started && this.current?.socket === socket) {
          this.current = null;
          this.o.onClose?.();
        }
      });
    });
  }
}

export interface WorkerNotifyServiceOptions {
  notifier: { check: () => Promise<CheckResult> };
  watch: Pick<HerdrEventWatch, "watch" | "stop" | "subscribed">;
  tickMs?: number;
  /** Events come in bursts (status change, then exit, then close): one check after the burst. */
  debounceMs?: number;
  safetyMs?: number;
  /** Changes when the launch registry changes (a new worker to watch), e.g. its mtime. */
  registryStamp?: () => number | null;
  now?: () => number;
}

/**
 * Runs the notifier: on herdr events while subscribed (plus due times, registry changes and a slow
 * safety check), every tick while not, trying to subscribe again on each tick.
 */
export class WorkerNotifyService {
  private timer: ReturnType<typeof setInterval> | null = null;
  private debounce: ReturnType<typeof setTimeout> | null = null;
  private running: Promise<void> | null = null;
  private again = false;
  private lastRun = 0;
  private nextAt: number | null = null;
  private stamp: number | null = null;
  private stopped = false;
  private readonly now: () => number;

  constructor(private readonly o: WorkerNotifyServiceOptions) {
    this.now = o.now ?? Date.now;
  }

  start(): void {
    void this.run();
    this.timer = setInterval(() => this.tick(), this.o.tickMs ?? TICK_MS);
    (this.timer as { unref?: () => void }).unref?.();
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    if (this.debounce) clearTimeout(this.debounce);
    this.o.watch.stop();
  }

  /** A herdr event: check soon. */
  poke(): void {
    if (this.stopped) return;
    if (this.debounce) clearTimeout(this.debounce);
    this.debounce = setTimeout(() => {
      this.debounce = null;
      void this.run();
    }, this.o.debounceMs ?? 1000);
    (this.debounce as { unref?: () => void }).unref?.();
  }

  private tick(): void {
    const now = this.now();
    const stamp = this.o.registryStamp?.() ?? null;
    const changed = stamp !== this.stamp;
    if (!this.o.watch.subscribed || changed || (this.nextAt !== null && this.nextAt <= now) || now - this.lastRun >= (this.o.safetyMs ?? SAFETY_MS)) {
      void this.run();
    }
  }

  /** One check, then (re)subscribe for the panes it found. Overlapping calls fold into one more run. */
  run(): Promise<void> {
    if (this.running) {
      this.again = true;
      return this.running;
    }
    this.running = (async () => {
      do {
        this.again = false;
        if (this.stopped) return;
        this.stamp = this.o.registryStamp?.() ?? null;
        this.lastRun = this.now();
        try {
          const result = await this.o.notifier.check();
          this.nextAt = result.nextAt;
          if (result.herdr && !this.stopped) await this.o.watch.watch(result.panes);
        } catch {
          // never throws; the next tick tries again
        }
      } while (this.again);
    })().finally(() => (this.running = null));
    return this.running;
  }
}

/** mtime of a file, or null: WorkerNotifyService registryStamp. */
export const mtimeOf = (path: string) => () => {
  try {
    return statSync(path).mtimeMs;
  } catch {
    return null;
  }
};
