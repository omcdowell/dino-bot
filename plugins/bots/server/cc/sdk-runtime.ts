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
 * Delivery is data: each inbox item goes as an SDK user message whose uuid this runtime keeps; Claude Code's
 * command_lifecycle `started` for that uuid is the ack, by the item's id (no typing, no text match, no paste wrap).
 * Status comes from session_state_changed (CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS): running is working, requires_action
 * blocked. A tool call outside the allow list asks the owner in the app (canUseTool -> engine permission event).
 *
 * The session lives as long as the daemon: a daemon restart ends it (a TUI in herdr outlives one). The next start is a
 * fresh session that says /hello and gets the OptChat view on its first prompt, as a restarted TUI does.
 */
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmodSync, mkdirSync, renameSync, writeFileSync } from "node:fs";
import { delimiter, dirname, join } from "node:path";
import type { SdkCanUseTool as CanUseTool, SdkMessage as SDKMessage, SdkOptions as Options, SdkPermissionResult as PermissionResult, SdkQuery as Query, SdkUserMessage as SDKUserMessage } from "./sdk-types";
import type { CcDelivery, CcDeliveryEvent } from "./deliver";
import { botEnv, ccRoute, envScript, findClaude, type CcEnsureOpts, type CcLaunchDeps } from "./launch";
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
  readonly permissions = new Map<string, (r: PermissionResult) => void>();
  readonly listeners = new Set<(e: CcDeliveryEvent) => void>();
  /** The system prompt it started with (a change starts a fresh session when it is quiet). */
  prompt = "";
  stopped = false;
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
}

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
  private readonly run;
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

  /** Starts the bot's session unless one runs (one start per bot at a time). */
  ensure(bot: string, opts: CcEnsureOpts): Promise<void> {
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
    const options: Options = {
      ...planOptions(plan.args),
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
    s.q = sdk.query({ prompt: s.input, options });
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
    for (const done of [...s.permissions.values()]) done({ behavior: "deny", message: "The session ended." });
    if (this.sessions.get(s.bot) === s) this.sessions.delete(s.bot);
    if (!s.stopped) {
      this.warn(`cc ${s.bot}: its Claude Code (SDK) session ended${error ? `: ${error}` : ""}`);
      s.opts.note?.(`cc ${s.bot}: its Claude Code session ended${error ? `: ${error}` : ""}; it starts again with the next message`);
    }
  }

  private onMessage(s: BotSession, m: SDKMessage) {
    if (m.type === "command_lifecycle") {
      const uuid = typeof m.command_uuid === "string" ? m.command_uuid : "";
      if (m.state !== "started") return;
      // Started while a command's turn runs (no result yet): Claude Code put it into that turn. Any command counts
      // (a background task's notification too), ours or not.
      const into = s.inTurn;
      s.inTurn = true;
      if (!s.pending.has(uuid)) return;
      const id = s.pending.get(uuid)!;
      s.pending.delete(uuid);
      if (id !== null) s.emit({ type: "ack", id, into });
      return;
    }
    if (m.type === "result") {
      s.inTurn = false;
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

  /** Sends a user message (the SDK's streaming input), tracked by a uuid of its own. */
  private send(s: BotSession, text: string, id: string | null) {
    const uuid = randomUUID();
    s.pending.set(uuid, id);
    s.input.push({ type: "user", message: { role: "user", content: text }, parent_tool_use_id: null, session_id: "", uuid } as SDKUserMessage);
  }

  /** Stops the running turn (the SDK's interrupt, as Esc in the TUI). */
  async interrupt(bot: string): Promise<void> {
    await this.sessions.get(bot)?.q?.interrupt();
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

  async close(): Promise<void> {
    await Promise.all([...this.sessions.keys()].map((b) => this.stop(b)));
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
        // A message sent and not yet taken: Claude Code has it queued (the engine waits for its ack, never sends again).
        if (s.pending.size) return "working";
        if (s.state === "idle" && (await this.refreshIfStale(s))) return "restarting";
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
      selfAck: () => true,
      startCompaction: async () => {
        const s = session();
        if (s && s.state !== "gone") this.send(s, "/compact", null);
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
    void this.ensure(s.bot, s.opts).catch((error: Error) => this.warn(`cc ${s.bot}: ${error.message}`));
    return true;
  }
}
