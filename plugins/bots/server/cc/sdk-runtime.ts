/**
 * A bot's Claude Code on the Claude Agent SDK (runtime "sdk", runtime.ts): one long-lived streaming-input session per
 * bot in the daemon, instead of the interactive TUI in a herdr pane (launch.ts). Everything else is shared:
 *
 * - the same launch: start-bot.sh with CC_RUNTIME=sdk writes the same settings.json and prints the same claude
 *   arguments (launch-cc.sh CC_PLAN_ONLY), mapped here onto the SDK's options; the same `claude` (findClaude), env
 *   (botEnv), proxy, view-cache shim and config folder (ccRoute), the user's own Claude login (never an API key);
 * - the same mods (view, inbox, guard) as plugins, talking to the same engine (engine.ts) over its HTTP host. Two mod
 *   jobs are the daemon's here: the system prompt (Claude Code runs no prompt.compose hook headless: the SDK's
 *   systemPrompt, the same text, systemPromptText) and the trigger mod's compaction ($.session.compact() is refused
 *   headless: a `/compact` message after each turn, which runs the view mod's session.compact as the TUI's does).
 *
 * Delivery is data, and this runtime's own (attach): the engine's inbox journals each message (pending-inputs.json,
 * for restarts), and this sends each item once as an SDK user message whose uuid it keeps. Claude Code's
 * command_lifecycle for that uuid is the answer, by the item's id: `started` with no turn running is the ack (the item
 * starts its turn), `started` while a turn runs is its fold into that turn (Claude Code takes a queued message at the
 * running turn's next tool call's end: caps.steer "into-turn"), `cancelled` before any start is a drop (undelivered).
 * There is no typing, ack deadline, retype or requeue: an item sent to a Claude Code process that ends before taking
 * it goes to the next process (it never ran); one taken whose turn died is logged unanswered (MemoryHost.restarted).
 * Status comes from session_state_changed (CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS): running is working, requires_action
 * blocked. A tool call outside the allow list asks the owner in the app (canUseTool -> engine permission event).
 *
 * A daemon restart ends the session's process (a TUI in herdr outlives one), and a running turn with it. The next
 * start resumes the same Claude Code session (its id kept in sdk-session.json) when the system prompt is unchanged, so
 * Claude Code goes on from its last compaction; the view mod does not put the view in front again (DINOBOT_CC_RESUMED).
 * A changed prompt, or a resume Claude Code refuses, starts a fresh session that gets the view on its first prompt.
 */
import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { delimiter, dirname, join } from "node:path";
import type { SdkCanUseTool as CanUseTool, SdkMessage as SDKMessage, SdkOptions as Options, SdkPermissionResult as PermissionResult, SdkQuery as Query, SdkUserMessage as SDKUserMessage } from "./sdk-types";
import type { CcDelivery, CcDeliveryEvent } from "./deliver";
import { botEnv, ccRoute, envScript, findClaude, type CcEnsureOpts, type CcLaunchDeps } from "./launch";
import type { MemoryHost } from "./memory-host";
import { loadSdk, type ClaudeSdk } from "./sdk-load";

/** start-bot.sh's plan (CC_RUNTIME=sdk): claude's arguments and its config folder. */
export interface CcPlan {
  args: string[];
  configDir?: string;
}

/** Flags of launch-cc.sh's that take no value. */
const BOOLEAN_FLAGS = new Set(["--strict-mcp-config", "--exclude-dynamic-system-prompt-sections", "--disable-slash-commands", "--verbose"]);

/**
 * launch-cc.sh's claude arguments as SDK options: the ones the SDK has an option for (it passes them on as the same
 * flags), the rest as extraArgs. Plugin folders become local plugins.
 */
export function planOptions(args: string[]): Pick<Options, "model" | "effort" | "sessionId" | "settings" | "settingSources" | "plugins" | "tools" | "strictMcpConfig" | "extraArgs"> {
  const out: ReturnType<typeof planOptions> = { extraArgs: {} };
  const plugins: NonNullable<Options["plugins"]> = [];
  for (let i = 0; i < args.length; i++) {
    const flag = args[i]!;
    if (!flag.startsWith("--")) throw new Error(`launch plan: unexpected argument ${JSON.stringify(flag)}`);
    if (BOOLEAN_FLAGS.has(flag)) {
      if (flag === "--strict-mcp-config") out.strictMcpConfig = true;
      else out.extraArgs![flag.slice(2)] = null;
      continue;
    }
    const value = args[++i];
    if (value === undefined) throw new Error(`launch plan: ${flag} has no value`);
    switch (flag) {
      case "--model":
        out.model = value;
        break;
      case "--effort":
        out.effort = value as Options["effort"];
        break;
      case "--session-id":
        out.sessionId = value;
        break;
      case "--settings":
        out.settings = value;
        break;
      case "--setting-sources":
        out.settingSources = value.split(",").filter(Boolean) as NonNullable<Options["settingSources"]>;
        break;
      case "--plugin-dir":
        plugins.push({ type: "local", path: value });
        break;
      case "--tools":
        out.tools = value.split(",").filter(Boolean);
        break;
      default:
        out.extraArgs![flag.slice(2)] = value;
    }
  }
  if (plugins.length) out.plugins = plugins;
  return out;
}

/**
 * A rate_limit_event's window as the usage ledger keeps the TUI's (`{kind, percentUsed 0-100, resetsAt ISO}`).
 * The SDK gives utilization as a fraction (Claude Code shows it as Math.round(utilization*100)) and resetsAt in seconds.
 */
export function rateLimitOf(info: { rateLimitType?: string; utilization?: number; resetsAt?: number } | undefined): { kind: string; percentUsed: number; resetsAt?: string } | null {
  if (!info || typeof info.rateLimitType !== "string" || typeof info.utilization !== "number" || !Number.isFinite(info.utilization) || info.utilization < 0) return null;
  const resetsAt = typeof info.resetsAt === "number" && Number.isFinite(info.resetsAt) ? new Date(info.resetsAt * 1000).toISOString() : undefined;
  return { kind: info.rateLimitType, percentUsed: Math.round(info.utilization * 1000) / 10, ...(resetsAt ? { resetsAt } : {}) };
}

/**
 * The bot's system prompt as the view mod composes it for the TUI (claude-code/view/hooks/register.js systemPrompt):
 * OptChat's prompt and a short environment section. The platform is the daemon's own (bots run on its host).
 */
export function systemPromptText(base: string, cwd: string, platform: NodeJS.Platform = process.platform, date = new Date()): string {
  if (!base) return "";
  const os = platform === "darwin" ? "macOS" : "Linux";
  return `${base}\n\n# Environment\nWorking directory: ${cwd}\nPlatform: ${os}, shell bash.\nToday's date: ${date.toISOString().slice(0, 10)}.`;
}

/** A pushable async queue: the session's streaming input. */
class Input implements AsyncIterable<SDKUserMessage> {
  private queue: SDKUserMessage[] = [];
  private wake: (() => void) | null = null;
  private ended = false;
  push(m: SDKUserMessage) {
    this.queue.push(m);
    this.wake?.();
  }
  end() {
    this.ended = true;
    this.wake?.();
  }
  async *[Symbol.asyncIterator]() {
    for (;;) {
      while (this.queue.length) yield this.queue.shift()!;
      if (this.ended) return;
      await new Promise<void>((r) => (this.wake = r));
      this.wake = null;
    }
  }
}

type SdkState = "starting" | "idle" | "working" | "blocked" | "gone";

/** One bot's SDK session. */
class BotSession {
  state: SdkState = "starting";
  readonly input = new Input();
  q: Query | null = null;
  /** Our messages' uuids not yet started -> the inbox item's id (null: the daemon's /compact). */
  readonly pending = new Map<string, string | null>();
  /** A command (message) started and its turn's result not yet come. */
  inTurn = false;
  /** The daemon's /compact started and its result not yet come: nothing is sent into it. */
  compacting = false;
  /**
   * The running turn's latest tool call (its tool_use id): a message folded into the turn now goes in at that call's
   * end, as Claude Code adds it after the call's result. Where the memory log puts it (InboxItem.after).
   */
  lastCall = "";
  /** Claude Code's session id (the init message's): resumed after a daemon restart. */
  sessionId = "";
  /** Started with `resume`. */
  resumed = false;
  /** The config folder it runs in (a resume needs the same one: the transcript is there). */
  configDir = "";
  readonly permissions = new Map<string, (r: PermissionResult) => void>();
  readonly listeners = new Set<(e: CcDeliveryEvent) => void>();
  /** The system prompt it started with (a change starts a fresh session when it is quiet). */
  prompt = "";
  stopped = false;
  /** The bot's settings file, on Claude Code's command line: how its process is found (killCli). */
  settings = "";
  /** Called when the running turn may have ended (a result, the session's end): interrupt's waits. */
  readonly ends = new Set<() => void>();
  constructor(readonly bot: string, readonly opts: CcEnsureOpts) {}
  emit(e: CcDeliveryEvent) {
    for (const l of this.listeners) l(e);
  }
}

export interface SdkRuntimeDeps extends Pick<CcLaunchDeps, "script" | "viewCache"> {
  /** The SDK module (tests: a fake); default loadSdk (found or fetched: sdk-load.ts). */
  sdk?: (env: NodeJS.ProcessEnv) => Promise<ClaudeSdk>;
  /** Runs start-bot.sh (tests). */
  run?: (bin: string, args: string[], env: NodeJS.ProcessEnv, timeoutMs: number) => Promise<{ code: number; stdout: string; stderr: string }>;
  /** Daemon log lines (claude's stderr, exits). */
  warn?: (text: string) => void;
  /** The env CLAUDE_CODE_* switches this runtime needs (tests may add more). */
  extraEnv?: Record<string, string>;
  /** Resume the bot's Claude Code session after a daemon restart (default true; false: a fresh session each start). */
  resume?: boolean;
  /** How long interrupt waits for the turn's end before each next step (tests: short). */
  stopMs?: number;
  /** The computer's processes (tests: a fake); default `ps`. */
  processes?: () => Promise<ProcessInfo[]>;
  /** Sends a signal (tests: a fake); default process.kill. */
  kill?: (pid: number, signal: NodeJS.Signals) => void;
}

/** interrupt's wait for the turn's end before it ends the session (and kills the running tool). */
const STOP_MS = 4_000;

/**
 * close(): how long each Claude Code gets to end by itself once its input ends, then until what is left is killed.
 * Together well under the time the daemon waits for a plugin's clean-up (2 s, plugins/runtime.ts): it starts the new
 * instance then, whatever still runs.
 */
const CLOSE_TERM_MS = 500;
const CLOSE_KILL_MS = 1_200;
const CLOSE_POLL_MS = 50;

export interface ProcessInfo {
  pid: number;
  ppid: number;
  args: string;
}

/** Every process with its parent and command line (`ps`, the same on Linux and macOS). */
export function listProcesses(): Promise<ProcessInfo[]> {
  return new Promise((resolve, reject) => {
    execFile("ps", ["-A", "-o", "pid=,ppid=,args="], { maxBuffer: 16 * 1024 * 1024 }, (error, stdout) => {
      if (error) return reject(error);
      const out: ProcessInfo[] = [];
      for (const line of String(stdout).split("\n")) {
        const m = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line);
        if (m) out.push({ pid: Number(m[1]), ppid: Number(m[2]), args: m[3]! });
      }
      resolve(out);
    });
  });
}

/** The processes under `roots`, whatever the depth. */
function childrenOf(list: ProcessInfo[], roots: number[]): number[] {
  const seen = new Set(roots);
  const out: number[] = [];
  for (const parent of seen)
    for (const p of list)
      if (p.ppid === parent && !seen.has(p.pid)) {
        seen.add(p.pid); // a Set's iteration goes on to what is added
        out.push(p.pid);
      }
  return out;
}
const killProcess = (pid: number, signal: NodeJS.Signals) => void process.kill(pid, signal);

/** What is kept to resume a bot's session: its id, and what it started with (a change starts a fresh one). */
interface SavedSession {
  id: string;
  prompt: string;
  configDir: string;
}
const promptHash = (text: string) => createHash("sha256").update(text).digest("hex").slice(0, 16);

function runFile(bin: string, args: string[], env: NodeJS.ProcessEnv, timeoutMs: number) {
  return new Promise<{ code: number; stdout: string; stderr: string }>((resolve) => {
    execFile(bin, args, { env, timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024 }, (error, stdout, stderr) => {
      const code = error ? (typeof (error as { code?: unknown }).code === "number" ? (error as { code: number }).code : 1) : 0;
      resolve({ code, stdout: String(stdout), stderr: String(stderr) });
    });
  });
}

export class SdkRuntime {
  private readonly sessions = new Map<string, BotSession>();
  private readonly starting = new Map<string, Promise<void>>();
  /** Listeners per bot: the engine subscribes once (setDelivery), sessions come and go. */
  private readonly listeners = new Map<string, Set<(e: CcDeliveryEvent) => void>>();
  /** Each bot's engine (its inbox journal and turn state), attached by the engine (CcDelivery.attach). */
  private readonly hosts = new Map<string, MemoryHost>();
  private readonly run;
  /** Settings files of every session started here: how close finds its process, one a stop has just ended included. */
  private readonly markers = new Set<string>();
  /** Set once close is called: nothing starts from then on (a start under way stops before its process). */
  private closing: Promise<void> | null = null;
  constructor(private readonly deps: SdkRuntimeDeps) {
    this.run = deps.run ?? runFile;
  }
  private warn(text: string) {
    (this.deps.warn ?? ((t: string) => console.warn(t)))(text);
  }

  /** Whether the bot's session runs (started or starting). */
  running(bot: string): boolean {
    const s = this.sessions.get(bot);
    return !!s && s.state !== "gone";
  }

  /** Starts the bot's session unless one runs (one start per bot at a time). Nothing once closed: the next instance does. */
  ensure(bot: string, opts: CcEnsureOpts): Promise<void> {
    if (this.closing) return Promise.resolve();
    const pending = this.starting.get(bot);
    if (pending) return pending;
    if (this.running(bot)) return Promise.resolve();
    const work = this.start(bot, opts);
    this.starting.set(bot, work);
    return work.finally(() => this.starting.delete(bot));
  }

  private async start(bot: string, opts: CcEnsureOpts): Promise<void> {
    const claude = findClaude(opts.env as NodeJS.ProcessEnv) ?? findClaude();
    if (!claude) throw new Error("Claude Code is not installed on this computer (claude.com/download), so this bot cannot start.");
    const sdk = await (this.deps.sdk ?? ((env) => loadSdk(env, (t) => opts.note?.(`cc ${bot}: ${t}`))))(opts.env as NodeJS.ProcessEnv);
    mkdirSync(opts.stateDir, { recursive: true, mode: 0o700 });
    const { proxy, configDir } = await ccRoute(bot, opts, this.deps.viewCache);
    const base: Record<string, string | undefined> = { ...opts.env, OPTCHAT_ENGINE_FILE: join(opts.stateDir, "engine.json"), OPTCHAT_MOD_LOG: join(opts.stateDir, "mod.jsonl") };
    base.PATH = [dirname(claude), base.PATH ?? process.env.PATH ?? ""].filter(Boolean).join(delimiter);
    // start-bot.sh wants the bot's env.sh (the TUI's pane loads it); written the same way, also a record of what runs.
    const file = join(opts.stateDir, "env.sh");
    writeFileSync(`${file}.tmp`, envScript(base, proxy), { mode: 0o600 });
    chmodSync(`${file}.tmp`, 0o600);
    renameSync(`${file}.tmp`, file);
    const r = await this.run(
      "sh",
      [this.deps.script],
      {
        PATH: base.PATH,
        HOME: opts.env.HOME ?? process.env.HOME ?? "",
        BOT: bot,
        CWD: opts.cwd,
        CCDIR: opts.stateDir,
        CLAUDE_DIR: dirname(claude),
        CC_RUNTIME: "sdk",
        ...(configDir ? { DINOBOT_CLAUDE_CONFIG_DIR: configDir } : {}),
        ...(proxy ? { CC_PROXY: "1" } : {}),
        ...(opts.model ? { CC_WORKER_MODEL: opts.model } : {}),
        ...(opts.effort ? { CC_WORKER_EFFORT: opts.effort } : {}),
      },
      60_000,
    );
    let plan: CcPlan | undefined;
    try {
      plan = (JSON.parse(r.stdout.trim().split("\n").pop() || "{}") as { plan?: CcPlan }).plan;
    } catch {}
    if (r.code !== 0 || !plan || !Array.isArray(plan.args)) throw new Error(`The bot's Claude Code did not start: ${(r.stderr || r.stdout).trim().split("\n").pop() ?? `exit ${r.code}`}`);
    const env: Record<string, string> = {
      ...botEnv(base, proxy),
      ...(plan.configDir ? { CLAUDE_CONFIG_DIR: plan.configDir } : {}),
      // Status frames (session_state_changed); which runtime runs the mods.
      CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS: "1",
      DINOBOT_CC_RUNTIME: "sdk",
      PWD: opts.cwd,
      ...this.deps.extraEnv,
    };
    const s = new BotSession(bot, opts);
    s.prompt = systemPromptText(opts.systemPrompt?.() ?? "", opts.cwd);
    s.configDir = plan.configDir ?? "";
    // The session of the daemon before, if it started with the same prompt and config folder: resumed.
    const saved = this.deps.resume === false ? null : this.loadSaved(opts.stateDir);
    const resume = saved && saved.prompt === promptHash(s.prompt) && saved.configDir === (plan.configDir ?? "") ? saved.id : "";
    if (resume) {
      s.resumed = true;
      env.DINOBOT_CC_RESUMED = "1";
    }
    const planned = planOptions(plan.args);
    s.settings = typeof planned.settings === "string" ? planned.settings : "";
    const canUseTool: CanUseTool = (tool, input, o) =>
      new Promise<PermissionResult>((resolve) => {
        const id = o.toolUseID || randomUUID();
        const done = (res: PermissionResult) => {
          if (!s.permissions.delete(id)) return;
          s.emit({ type: "permission-done", id });
          if (!s.permissions.size && s.state === "blocked") s.state = "working";
          resolve(res);
        };
        s.permissions.set(id, done);
        o.signal.addEventListener("abort", () => done({ behavior: "deny", message: "The turn was stopped." }), { once: true });
        s.state = "blocked";
        s.emit({ type: "permission", id, tool, input, ...(o.title ? { title: o.title } : {}), ...(o.description ? { description: o.description } : {}) });
      });
    if (resume) delete planned.sessionId;
    const options: Options = {
      ...planned,
      ...(resume ? { resume } : {}),
      pathToClaudeCodeExecutable: claude,
      cwd: opts.cwd,
      env,
      ...(s.prompt ? { systemPrompt: s.prompt } : {}),
      canUseTool,
      stderr: (data) => {
        const line = data.trim();
        if (line) this.warn(`cc ${bot} (sdk): ${line.slice(0, 500)}`);
      },
    };
    // Closed while it was starting: no process. (query starts it at once, so nothing can come between.)
    if (this.closing) return;
    if (s.settings) this.markers.add(s.settings);
    s.q = sdk.query({ prompt: s.input, options });
    if (resume) opts.note?.(`cc ${bot}: resuming its Claude Code session ${resume}`);
    // Messages sent from now on wait in Claude Code's queue until it is ready: the session takes them.
    s.state = "idle";
    this.sessions.set(bot, s);
    // The engine's listeners for this bot follow every session of it.
    const ls = this.listeners.get(bot);
    if (ls) for (const l of ls) s.listeners.add(l);
    void this.follow(s);
  }

  /** Reads the session's messages until it ends: status, acks, turn ends. */
  private async follow(s: BotSession) {
    let error = "";
    try {
      for await (const m of s.q!) this.onMessage(s, m as SDKMessage);
    } catch (e) {
      error = (e as Error).message;
    }
    s.state = "gone";
    for (const end of [...s.ends]) end();
    for (const done of [...s.permissions.values()]) done({ behavior: "deny", message: "The session ended." });
    if (this.sessions.get(s.bot) === s) this.sessions.delete(s.bot);
    // A resume Claude Code refused (no such conversation): the next start is a fresh session.
    if (s.resumed && !s.sessionId) this.forget(s.opts.stateDir);
    const h = this.hosts.get(s.bot);
    // Sent and never taken: it never ran, so it goes to the next process (not twice: this one is gone).
    if (h && !h.closed) {
      let back = false;
      for (const id of s.pending.values()) {
        const item = id === null ? undefined : h.items.find((i) => i.id === id && i.state === "delivering");
        if (item) {
          item.state = "queued";
          back = true;
        }
      }
      if (back) h.saveInbox();
    }
    s.pending.clear();
    if (!s.stopped) {
      this.warn(`cc ${s.bot}: its Claude Code (SDK) session ended${error ? `: ${error}` : ""}`);
      s.opts.note?.(`cc ${s.bot}: its Claude Code session ended${error ? `: ${error}` : ""}; it starts again with the next message`);
      // Its running turn died with it (contract rule 6): logged unanswered, and the turn ends.
      if (h && !h.closed) h.restarted();
    }
  }

  private onMessage(s: BotSession, m: SDKMessage) {
    if (m.type === "system" && m.subtype === "init" && typeof m.session_id === "string" && m.session_id && m.session_id !== s.sessionId) {
      s.sessionId = m.session_id;
      if (this.deps.resume !== false) this.save(s);
      return;
    }
    if (m.type === "command_lifecycle") {
      const uuid = typeof m.command_uuid === "string" ? m.command_uuid : "";
      if (m.state === "started") {
        const ours = s.pending.has(uuid);
        const id = ours ? s.pending.get(uuid)! : undefined;
        if (ours) s.pending.delete(uuid);
        if (id === null) {
          // The daemon's /compact: no turn of the bot's, nothing is sent into it.
          s.compacting = true;
          return;
        }
        // Started while a command's turn runs (no result yet): Claude Code put it into that turn. Any command counts
        // (a background task's notification too), ours or not.
        const into = s.inTurn && !s.compacting;
        s.inTurn = true;
        if (id !== undefined) this.taken(s, id, into);
        return;
      }
      if (m.state === "cancelled" || m.state === "canceled") {
        // Dropped before it ever started (a started one's turn ends with its result): undelivered.
        if (!s.pending.has(uuid)) return;
        const id = s.pending.get(uuid)!;
        s.pending.delete(uuid);
        if (id !== null) this.dropped(s, id);
        void this.flush(s.bot);
      }
      return;
    }
    if (m.type === "assistant") {
      const content = (m as { message?: { content?: unknown } }).message?.content;
      if (Array.isArray(content))
        for (const b of content as { type?: unknown; id?: unknown }[]) if (b?.type === "tool_use" && typeof b.id === "string") s.lastCall = b.id;
      return;
    }
    if (m.type === "result") {
      s.inTurn = false;
      s.lastCall = "";
      s.compacting = false;
      void this.flush(s.bot);
      for (const end of [...s.ends]) end();
      return;
    }
    if (m.type === "rate_limit_event") {
      const r = rateLimitOf(m.rate_limit_info);
      if (r) s.emit({ type: "rate-limits", rateLimits: [r] });
      return;
    }
    if (m.type === "system" && m.subtype === "session_state_changed") {
      const st = (m as { state?: unknown }).state;
      if (st === "idle") s.state = "idle";
      else if (st === "requires_action") s.state = "blocked";
      else if (st === "running") s.state = s.permissions.size ? "blocked" : "working";
      return;
    }
  }

  /**
   * Claude Code took the item (command_lifecycle `started`): it starts its turn, or (`into`) it went into the running
   * turn, which answers it. Either way it is in that turn's compaction (MemoryHost.append: `folded` if it is not).
   */
  private taken(s: BotSession, id: string, into: boolean) {
    const h = this.hosts.get(s.bot);
    if (!h || h.closed) return;
    const item = h.items.find((i) => i.id === id && i.state !== "submitted");
    if (!item) return;
    item.state = "submitted";
    if (into) {
      item.folded = true;
      // In at the end of the call that runs now: logged there (MemoryHost.append), when Claude Code took it.
      if (s.lastCall) item.after = s.lastCall;
      item.takenAt = new Date().toISOString();
    }
    else Object.assign(h.turn, { running: true, since: Date.now() });
    h.saveInbox();
    h.deliveryLog({ ev: into ? "merged" : "acked", id, how: "id" });
    h.emit(into ? { type: "merged", id, text: item.text } : { type: "started", id, text: item.text });
    void this.flush(s.bot);
  }

  /** Claude Code dropped the item before it ever ran (command_lifecycle `cancelled`): undelivered, never sent again. */
  private dropped(s: BotSession, id: string) {
    const h = this.hosts.get(s.bot);
    if (!h || h.closed) return;
    const item = h.items.find((i) => i.id === id && i.state === "delivering");
    if (!item) return;
    h.items = h.items.filter((i) => i !== item);
    h.saveInbox();
    const reason = "Claude Code dropped it before it ran";
    h.deliveryLog({ ev: "undelivered", id, reason });
    h.emit({ type: "undelivered", id, reason });
  }

  /**
   * The bot's engine hands this runtime its inbox (CcDelivery.attach). A fresh process's /hello
   * (MemoryHost.restarted) puts every item not yet taken back in the queue: those this live process has been sent stay
   * sent, so none goes twice.
   */
  attach(bot: string, host: MemoryHost): () => void {
    this.hosts.set(bot, host);
    const off = host.onEvent((e) => {
      if (e.type !== "session" || !e.restarted) return;
      const s = this.sessions.get(bot);
      if (!s) return;
      const live = new Set([...s.pending.values()].filter((id): id is string => id !== null));
      let kept = false;
      for (const i of host.items)
        if (live.has(i.id) && i.state === "queued") {
          i.state = "delivering";
          kept = true;
        }
      if (kept) host.saveInbox();
    });
    return () => {
      off();
      if (this.hosts.get(bot) === host) this.hosts.delete(bot);
    };
  }

  private readonly flushing = new Set<string>();
  /**
   * Sends the bot's next queued item when Claude Code can take it: no compaction due or running, no permission
   * waiting, none of ours still queued in Claude Code (one at a time, in order). While a turn runs the item goes at
   * once: Claude Code folds it into that turn at its next tool call's end, or runs it as the next turn. The engine's
   * pump (every tick) and this runtime's own events call it.
   */
  async flush(bot: string): Promise<void> {
    const h = this.hosts.get(bot);
    const s = this.sessions.get(bot);
    if (!h || h.closed || !s || s.state === "gone" || this.closing || this.starting.has(bot) || this.flushing.has(bot)) return;
    this.flushing.add(bot);
    try {
      const now = Date.now();
      const busy = !h.idle(now);
      if (h.turn.compactDue || s.compacting || s.permissions.size) return;
      // The turn ended in Claude Code and its end is not reported yet (the inbox mod's turn.complete): its compaction first.
      if (h.turn.running && !s.inTurn) return;
      if ([...s.pending.values()].some((id) => id !== null)) return;
      const item = h.items.find((i) => i.state === "queued");
      if (!item) return;
      if (!busy && !s.inTurn && s.state === "idle" && (await this.refreshIfStale(s))) return;
      if (this.sessions.get(bot) !== s || item.state !== "queued" || !h.items.includes(item) || h.closed) return;
      item.state = "delivering";
      h.saveInbox();
      h.deliveryLog({ ev: "sent", id: item.id, into: s.inTurn });
      this.send(s, item.text, item.id);
    } finally {
      this.flushing.delete(bot);
    }
  }

  private loadSaved(stateDir: string): SavedSession | null {
    try {
      const v = JSON.parse(readFileSync(join(stateDir, "sdk-session.json"), "utf8"));
      return v && typeof v.id === "string" && v.id && typeof v.prompt === "string" ? { id: v.id, prompt: v.prompt, configDir: typeof v.configDir === "string" ? v.configDir : "" } : null;
    } catch {
      return null;
    }
  }
  private save(s: BotSession) {
    const file = join(s.opts.stateDir, "sdk-session.json");
    try {
      const saved: SavedSession = { id: s.sessionId, prompt: promptHash(s.prompt), configDir: s.configDir };
      writeFileSync(`${file}.tmp`, JSON.stringify(saved), { mode: 0o600 });
      renameSync(`${file}.tmp`, file);
    } catch (error) {
      this.warn(`cc ${s.bot}: cannot keep its session id: ${(error as Error).message}`);
    }
  }
  private forget(stateDir: string) {
    const file = join(stateDir, "sdk-session.json");
    if (existsSync(file)) rmSync(file, { force: true });
  }

  /** Sends a user message (the SDK's streaming input), tracked by a uuid of its own. */
  private send(s: BotSession, text: string, id: string | null) {
    const uuid = randomUUID();
    s.pending.set(uuid, id);
    s.input.push({ type: "user", message: { role: "user", content: text }, parent_tool_use_id: null, session_id: "", uuid } as SDKUserMessage);
  }

  /**
   * Stops the running turn (the SDK's interrupt, as Esc in the TUI), always within a few seconds. The interrupt is
   * sent and the turn's result awaited for `stopMs`. With none, Claude Code is not acting on the interrupt (it acts in
   * well under a second when it does, whatever the tool), so the session is ended: Claude Code is killed, then the
   * running tool's processes (its children, which outlive it otherwise). Killing only the tool would not do: Claude
   * Code takes the killed tool as a failed call and the model goes on. The next message starts Claude Code
   * again on the same session (resumed, as after a restart). Never throws.
   */
  async interrupt(bot: string): Promise<void> {
    const s = this.sessions.get(bot);
    if (!s?.q || s.state === "gone") return;
    const ms = this.deps.stopMs ?? STOP_MS;
    const ended = this.turnEnd(s);
    s.q.interrupt().catch((error: Error) => this.warn(`cc ${bot}: interrupt: ${error.message}`));
    if (!s.inTurn || (await ended.within(ms))) return ended.off();
    ended.off();
    if (this.sessions.get(bot) !== s) return;
    const killed = await this.killCli(s).catch((error: Error) => {
      this.warn(`cc ${bot}: could not kill Claude Code: ${error.message}`);
      return 0;
    });
    this.warn(`cc ${bot}: the turn did not stop in ${ms} ms; ${killed ? `killed ${killed} tool process(es) and ` : ""}ending its Claude Code session (the next message resumes it)`);
    s.opts.note?.(`cc ${bot}: the turn did not stop, so its Claude Code session was ended; the next message resumes it`);
    await this.stop(bot);
  }

  /** The end of the session's running turn (its result, or the session's end) as a wait with a limit. */
  private turnEnd(s: BotSession): { within(ms: number): Promise<boolean>; off(): void } {
    let done = !s.inTurn || s.state === "gone";
    const wakes = new Set<() => void>();
    const check = () => {
      if (done || (s.inTurn && s.state !== "gone")) return;
      done = true;
      for (const w of wakes) w();
    };
    s.ends.add(check);
    return {
      within: (ms) =>
        new Promise<boolean>((resolve) => {
          if (done) return resolve(true);
          const wake = () => {
            clearTimeout(timer);
            wakes.delete(wake);
            resolve(true);
          };
          const timer = setTimeout(() => {
            wakes.delete(wake);
            resolve(done);
          }, ms);
          wakes.add(wake);
        }),
      off: () => void s.ends.delete(check),
    };
  }

  /**
   * Kills Claude Code at once, then the processes it started (the running tool's, found first: once Claude Code is
   * gone they are no longer its children). Claude Code first, so it never sees its tool fail and goes on. -> how many
   * tool processes.
   */
  /**
   * This daemon's Claude Code of the bot among the computer's processes: started with the bot's own settings file
   * (start-bot.sh's plan). A `claude` that is a shim (a script starting the real CLI with the same arguments): the CLI
   * is the last of them.
   */
  private cliOf(s: BotSession, list: ProcessInfo[]): ProcessInfo | null {
    const marker = s.settings;
    const runs = (p: ProcessInfo) => !!marker && p.args.includes(marker);
    let cli = list.find((p) => p.ppid === process.pid && runs(p));
    if (!cli) return null;
    for (;;) {
      const outer: ProcessInfo = cli;
      const inner = list.find((p) => p.ppid === outer.pid && runs(p));
      if (!inner) return cli;
      cli = inner;
    }
  }

  private async killCli(s: BotSession): Promise<number> {
    const list = await (this.deps.processes ?? listProcesses)();
    const cli = this.cliOf(s, list);
    if (!cli) return 0;
    const tree = childrenOf(list, [cli.pid]);
    const kill = this.deps.kill ?? killProcess;
    try {
      kill(cli.pid, "SIGKILL");
    } catch {}
    let n = 0;
    for (const pid of tree) {
      try {
        kill(pid, "SIGKILL");
        n++;
      } catch {}
    }
    return n;
  }

  /** The owner's answer to a tool call waiting for permission (provider.ts, the app's card). -> false when it is no longer waiting. */
  answer(bot: string, id: string, response: { behavior: "allow" | "deny"; message?: string; updatedInput?: Record<string, unknown> }): boolean {
    const done = this.sessions.get(bot)?.permissions.get(id);
    if (!done) return false;
    done(response.behavior === "allow" ? { behavior: "allow", ...(response.updatedInput ? { updatedInput: response.updatedInput } : {}) } : { behavior: "deny", message: response.message || "The owner denied this." });
    return true;
  }

  /** Ends the bot's session (a move back to the TUI, a daemon stop). */
  async stop(bot: string): Promise<void> {
    const s = this.sessions.get(bot);
    if (!s) return;
    s.stopped = true;
    s.input.end();
    s.q?.close();
    this.sessions.delete(bot);
  }

  /**
   * Idle-stop (engine/idle.ts): ends the bot's Claude Code process when nothing is unfinished in it (no turn, no
   * compaction, nothing sent and not yet taken, no permission waiting, the engine idle with nothing queued) and it
   * runs no process of its own (a background task: its notice would start a turn). The session id is kept, so the
   * next message's ensure resumes the same Claude Code session. -> true when no session of the bot runs now.
   */
  async park(bot: string): Promise<boolean> {
    if (this.starting.has(bot)) return false;
    const s = this.sessions.get(bot);
    if (!s || s.state === "gone") return true;
    const h = this.hosts.get(bot);
    const quiet = () =>
      this.sessions.get(bot) === s && !this.starting.has(bot) && s.state === "idle" && !s.inTurn && !s.compacting && !s.pending.size && !s.permissions.size && !this.flushing.has(bot) && (!h || (h.idle() && !h.queued));
    if (!quiet()) return false;
    // A background task (a `run_in_background` command, a sub-agent's shell) lives under the CLI: kept running.
    const list = await (this.deps.processes ?? listProcesses)().catch(() => null);
    if (!list) return false;
    const cli = this.cliOf(s, list);
    if (cli && list.some((p) => p.ppid === cli.pid)) return false;
    if (!quiet()) return false;
    s.opts.note?.(`cc ${bot}: idle; its Claude Code process stops until the next message (the session is kept)`);
    await this.stop(bot);
    return true;
  }

  /**
   * The plugin stops (a reload, a daemon stop): every session ends, and with it its Claude Code process and what that
   * runs (a tool, a background command), as they end with the daemon's service. Resolves once they are gone, killed
   * after CLOSE_KILL_MS at the latest: the next instance resumes the same sessions, one process each.
   */
  close(): Promise<void> {
    return (this.closing ??= Promise.resolve().then(() => this.endAll()));
  }

  private async endAll(): Promise<void> {
    const t0 = Date.now(); // before the first look at the processes: a busy computer takes its time over it
    const list = this.deps.processes ?? listProcesses;
    const starting = Promise.allSettled([...this.starting.values()]);
    // Looked up before any ends: a command whose Claude Code is gone is no longer its child. By pid from here on: the
    // next instance's processes have the same parent and settings files.
    const before = await list().catch((error: Error) => {
      this.warn(`cc: cannot list the processes: ${error.message}`);
      return null;
    });
    const mine = (p: ProcessInfo) => p.ppid === process.pid && [...this.markers].some((m) => p.args.includes(m));
    const clis = (before ?? []).filter(mine).map((p) => p.pid);
    const all = new Set([...clis, ...childrenOf(before ?? [], clis)]);
    await Promise.all([...this.sessions.keys()].map((b) => this.stop(b)));

    const kill = this.deps.kill ?? killProcess;
    const signal = (pids: number[], s: NodeJS.Signals) => {
      for (const pid of pids)
        try {
          kill(pid, s);
        } catch {}
    };
    let termed = false;
    let killed = false;
    let now = before ?? [];
    while (all.size) {
      now = await list().catch(() => now);
      const live = new Set(now.map((p) => p.pid));
      for (const pid of childrenOf(now, [...all].filter((pid) => live.has(pid)))) all.add(pid); // started meanwhile
      const left = [...all].filter((pid) => live.has(pid));
      if (!left.length) break;
      const ms = Date.now() - t0;
      if (killed && ms >= CLOSE_KILL_MS + CLOSE_TERM_MS / 2) break;
      if (!killed && ms >= CLOSE_KILL_MS) {
        killed = termed = true;
        this.warn(`cc: ${left.length} process(es) of the bots' Claude Code did not end in ${ms} ms; killed`);
        signal(left, "SIGKILL");
      }
      // Claude Code gets CLOSE_TERM_MS to end by itself; its commands are told as soon as it is gone.
      if (!termed && (ms >= CLOSE_TERM_MS || !clis.some((pid) => live.has(pid)))) {
        termed = true;
        signal(left, "SIGTERM");
      }
      await new Promise((r) => setTimeout(r, CLOSE_POLL_MS));
    }
    // A start under way writes the bot's files (start-bot.sh): the next instance's start comes after it, if it can.
    await Promise.race([starting, new Promise((r) => setTimeout(r, Math.max(0, CLOSE_KILL_MS - (Date.now() - t0))))]);
  }

  /** The session as the engine's delivery (deliver.ts): messages as data, acks by id, status from Claude Code's frames. */
  delivery(bot: string): CcDelivery {
    const session = () => this.sessions.get(bot);
    return {
      state: async () => {
        if (this.starting.has(bot)) return "restarting";
        const s = session();
        if (!s || s.state === "gone") return "gone";
        if (s.permissions.size) return "blocked";
        // A message sent and not yet taken: Claude Code has it queued.
        if (s.pending.size) return "working";
        return s.state;
      },
      prompt: async (text, id) => {
        const s = session();
        if (!s || s.state === "gone") return { ok: false, code: "gone", message: "no Claude Code session" };
        this.send(s, text, id ?? null);
        return { ok: true };
      },
      // Nothing is typed, so nothing is left in a composer.
      clear: async () => {},
      // Acks come by id: the engine never looks for the text in a transcript.
      sessionFile: async () => null,
      subscribe: (listener) => {
        let ls = this.listeners.get(bot);
        if (!ls) this.listeners.set(bot, (ls = new Set()));
        ls.add(listener);
        session()?.listeners.add(listener);
        return () => {
          ls!.delete(listener);
          session()?.listeners.delete(listener);
        };
      },
      attach: (host) => this.attach(bot, host),
      selfAck: () => true,
      flush: () => this.flush(bot),
      startCompaction: async () => {
        const s = session();
        if (!s || s.state === "gone") return;
        // One of ours still queued in Claude Code (sent mid-turn, not folded in): it runs first as its own turn, and
        // the compaction follows that turn's end.
        if ([...s.pending.values()].some((id) => id !== null)) return;
        this.send(s, "/compact", null);
      },
    };
  }

  /**
   * The system prompt is fixed for a session (the TUI's view mod composes it per request: its date, a skill added).
   * When it changed and the bot is quiet (nothing unfinished: engine.ts quiet), a fresh session starts with the new one;
   * its first prompt gets the OptChat view, as after every compaction. -> true when it is being started again.
   */
  private async refreshIfStale(s: BotSession): Promise<boolean> {
    const want = systemPromptText(s.opts.systemPrompt?.() ?? "", s.opts.cwd);
    if (!want || want === s.prompt || !s.opts.quiet?.()) return false;
    s.opts.note?.(`cc ${s.bot}: its system prompt changed; a fresh Claude Code session starts with it`);
    await this.stop(s.bot);
    this.forget(s.opts.stateDir);
    void this.ensure(s.bot, s.opts).catch((error: Error) => this.warn(`cc ${s.bot}: ${error.message}`));
    return true;
  }
}
