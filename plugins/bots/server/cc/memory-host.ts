/**
 * The memory side of a bot on Claude Code (engine contract U3): everything OptChat keeps whatever engine runs the
 * turns. pi-optchat's own Memory (log, summary tree, view) under its profile lock, the inbox journal
 * (pending-inputs.json) and its receipts, the turn's state, the compaction jobs and their runners, the system
 * prompt, and the log's replay for a reopened chat.
 *
 * It types nothing and knows no route: the Claude Code bridge (bridge.ts) delivers the inbox's messages and turns the
 * mods' calls into calls here; CcEngine (engine.ts) is the two together. Behaviour is CcEngine's as it was: this is
 * its memory half, moved.
 */
import { randomUUID } from "node:crypto";
import { appendFileSync, existsSync, readdirSync, readFileSync, writeFileSync, renameSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
// The turn lifecycle pi-optchat's controller runs too (open, between turns, log, end, close): one module for both engines.
import {
  cap,
  compactorOfPick,
  compactorPrompt,
  CompactorError,
  NODE,
  readSettings,
  Turns,
  writeLine,
  type Compression,
  type HostCompactor,
  type Kind,
  type Memory,
} from "pi-optchat/api";
import { ccBotSkills, formatCcSkills, type CcSkill } from "./skills";
import { readSettings as readBotsSettings } from "../settings";
import { SONNET_COMPACTOR } from "../../shared/compactor";
import { botRunner, compactorChosen, isClaudeCompactor, parseRunner, resolveRunner, type CompactorRunner, type RunnerWhy } from "./compactor-runner";
import { claudeFamily, SummaryModel } from "./claude-model";
import type { SonnetSource } from "./latest-sonnet";
import { spawnPiRunner, type PiRunner } from "./pi-runner";
import { anthropicPrice, priceOf, type CcRunUsage, type CcTokens } from "./usage";
import { plainPrompt, sameText, typedText, type CcDelivery } from "./deliver";
import { cutReceipt, isCut, TurnText, unmarked } from "./turn-text";
import { ledgerTokens, type EngineError, type EngineSession, type EngineUsage } from "../engine/contract";
import { contextText, standingInstructions, turnContext, type TurnContextSource } from "../engine/turn-context";

/** A compaction the TUI's inbox mod runs with `$.model.complete`. */
export interface CcJob {
  id: string;
  model: string;
  effort?: string;
  maxTokens: number;
  system: string;
  prompt: Array<{ text: string; cache?: boolean }>;
}
/** model: what Claude Code says it ran on. */
export type CcJobResult = { text: string; model?: string } | { error: string; status?: number; retryAfterMs?: number };

export type CcImage = { data: string; mimeType?: string };

/** What the mods report about the session, for the app's timeline. */
export type CcEvent =
  /** origin: Claude Code's origin kind of a turn the TUI started itself (`composer` typed, `task-notification`…). */
  | { type: "started"; id: string | null; text: string; origin?: string }
  /**
   * A prompt Claude Code put into the running turn (a background task's notice that came mid-turn, text typed over the
   * turn): no turn of its own; the running turn's end ends it.
   */
  | { type: "into"; text: string; origin?: string }
  /** partial: the step's answer so far (it streams); the step's last one is whole. */
  | { type: "step"; answer: string; partial?: boolean }
  /** A thinking block of a step, the whole of it so far (`block` names it: turn, step, block index), sent as it grows. */
  | { type: "thinking"; block: string; text: string }
  /** images: what the tool returned as images (base64 or a data URL), for the app's chat image store. While it runs, `output` is its output so far (a Bash command's, live). */
  | { type: "tool"; phase: "running" | "done"; id: string; name: string; input?: unknown; output?: string; isError?: boolean; images?: CcImage[] }
  /** reason: Claude Code's (`answer`, `aborted`, `refusal`, `error`); `detail`: the refusal's explanation or the error's text. */
  | { type: "complete"; aborted: boolean; reason: string | null; detail?: string }
  | { type: "session"; restarted: boolean }
  /** The TUI's figures so far (server/cc/usage.ts): context, Claude Code's cost, tokens, rate limits. */
  | { type: "usage"; usage: CcRunUsage }
  /**
   * A summary's cost: `costUsd` null when no price is known; `engine` what it ran on ("Claude Code", "pi", the own
   * engine's label). `inRun`: Claude Code's own session cost has it already (its `$.model.complete`), so the chat's
   * total does not add it again.
   */
  | { type: "extra-usage"; tokens: CcTokens; costUsd: number | null; model: string | null; engine: string; inRun?: boolean }
  /** An inbox item typed just as a turn of the TUI's own started: Claude Code put it into that turn, which answered it. */
  | { type: "merged"; id: string; text: string }
  /** An inbox item the TUI never took (typed and not seen, too often): it leaves the inbox. */
  | { type: "undelivered"; id: string; reason: string }
  /** The TUI waits on a permission prompt or a question in its terminal: inbox items wait too. */
  | { type: "blocked"; since: number }
  /** A tool call of the SDK runtime waits for the owner's answer (canUseTool): answered in the app (provider.ts). */
  | { type: "permission"; id: string; tool: string; input: Record<string, unknown>; title?: string; description?: string }
  /** That tool call was answered (or its session ended). */
  | { type: "permission-done"; id: string }
  /** The plan's windows the SDK runtime saw (rate_limit_event): they go to the bot's usage ledger, as the TUI's /usage reports. */
  | { type: "rate-limits"; rateLimits: Array<{ kind: string; percentUsed: number; resetsAt?: string }> }
  /** A warning of the bot's memory or its compactions (also in the daemon log): pi-optchat shows them in the chat. */
  | { type: "warning"; text: string };

export interface InboxItem {
  id: string;
  /** Normalised as typed (deliver.ts typedText), so the receipt match holds. */
  text: string;
  date: string;
  state?: "queued" | "delivering" | "submitted";
  /** Times typed into the TUI. */
  typed?: number;
  /**
   * When it was first typed (ms). From then on the item may be in Claude Code whatever the acks said: a retype first
   * looks in the transcript from here, and a late hook or the turn log that carries it counts as its delivery (DS3).
   */
  firstTypedAt?: number;
  /**
   * SDK runtime: Claude Code took it into the turn that was running (a mid-turn message, folded in at a tool call's
   * end). That turn's compaction logs it; if the compaction does not carry it, the log takes it after the turn's.
   */
  folded?: boolean;
  /** Folded in at the end of this tool call (its tool_use id): logged right after its result, where it was taken. */
  after?: string;
  /** Folded: when Claude Code took it (ISO), its log date. */
  takenAt?: string;
}

export interface CcEngineOptions {
  /** The bot's environment (user name, bot prompt file): the turn and compaction prompts read it. */
  env?: NodeJS.ProcessEnv;
  warn?: (s: string) => void;
  /** Most compaction jobs handed to the TUI at once. */
  parallel?: number;
  /** The bot's folder (~/bots/<bot>): its own skills (`.agents/skills`). */
  botDir?: string;
  /** The bots plugin's shared skills (plugins/bots/skills), listed in the prompt as for a pi bot. */
  skillsDir?: string;
  /** The pi runner (default: spawn the host's pi CLI). */
  pi?: PiRunner;
  /** The host's default compactor runner (default: bots settings `compactorRunner`, read at each summary). */
  hostRunner?: () => CompactorRunner | null;
  /** The host's compaction model, for a profile that names none (default: bots settings `models.compaction`, read at each summary). */
  hostCompactor?: () => HostCompactor | null;
  /** Test seam: the newest Sonnets (default: the daemon's). */
  sonnets?: SonnetSource;
  /** How long pi is left alone after it failed (default 5 min); summaries run in-session meanwhile. */
  piRestMs?: number;
  /** The bot's TUI, which the engine types messages into (launch.ts herdrDelivery). None: messages wait. */
  delivery?: CcDelivery;
  /** No ack (the mods' prompt.submit hook) this long after typing: look in the transcript, then type again. */
  ackMs?: number;
  /** Times an item is typed before it is given up. */
  maxTyped?: number;
  /** How often the engine looks for an item to type. */
  tickMs?: number;
  /**
   * The engine's own one-shot completion (caps.complete: Antigravity's `agy -p`): the in-session runner, and the
   * default for this engine's summaries whatever the compactor model (a bot's own compactorRunner "pi" still wins).
   */
  ownCompactor?: OwnCompactor;
}

/** A summary through the engine's own login, outside any turn (MemoryHost.attempt). */
export interface OwnCompactor {
  /** The engine's name in errors and logs ("Antigravity"). */
  label: string;
  /** The model it runs summaries on now (for the status and the usage log). */
  model(): string | undefined;
  run(system: string, prompt: string, signal: AbortSignal): Promise<{ text: string; tokens?: CcTokens; model?: string } | { error: string; status?: number; retryAfterMs?: number }>;
  /**
   * The routes for a Claude compactor, in order (CR1: never pi): Claude Code (claude-route.ts), then the engine's own
   * Claude models if it has any (Antigravity's, on `agy -p`). When none can run it the summary runs on `run` (the
   * engine's summary model) and the chat is told once.
   */
  claude?: readonly OwnClaude[];
}

/** A Claude compactor model as the profile names it (`claude-sonnet-5-5`) and its thinking level. */
export interface ClaudeCompactor {
  model: string;
  thinking: string;
}

export interface OwnClaude {
  /** Its name in errors and logs ("Claude Code"). */
  name: string;
  /** Why it is not there at all on this computer (nothing to try); null: it is. */
  missing?(): string | null;
  /** The model it runs, as the status and the usage show it (`claude-sonnet-5-5-medium`); undefined: it cannot. */
  label(c: ClaudeCompactor): string | undefined;
  run(
    c: ClaudeCompactor,
    system: string,
    prompt: CcJob["prompt"],
    signal: AbortSignal,
  ): Promise<{ text: string; tokens?: CcTokens; model?: string; costUsd?: number | null; engine: string } | { error: string }>;
}

/**
 * The summariser of an engine that implements the contract's one-shot `complete` (caps.complete): what makes the
 * runner `"engine"` (shared/compactor-runner.ts) available to its bots. A new engine passes this as `ownCompactor`.
 */
export function ownCompactorOf(label: string, model: () => string | undefined, complete: NonNullable<EngineSession["complete"]>, claude?: readonly OwnClaude[]): OwnCompactor {
  return {
    label,
    model,
    ...(claude ? { claude } : {}),
    run: async (system, prompt, signal) => {
      try {
        const r = await complete({ system, prompt, signal });
        const u = r.usage;
        const tokens = u ? ledgerTokens(u) : undefined;
        return { text: r.text, ...(tokens ? { tokens } : {}), ...(u?.model ? { model: u.model } : {}) };
      } catch (error) {
        if (signal.aborted) throw error;
        // The status and wait the engine was given; failing that, what its kind of failure means. The text is kept as it
        // is: pi-optchat's classify reads the provider's own words in it (an account out of credits).
        const { kind, status = kind === "rate-limit" ? 429 : kind === "auth" ? 401 : undefined, retryAt } = error as EngineError;
        const wait = Date.parse(retryAt ?? "") - Date.now();
        return { error: (error as Error).message, ...(status !== undefined ? { status } : {}), ...(wait > 0 ? { retryAfterMs: wait } : {}) };
      }
    },
  };
}

export const BUSY_TURN_MS = 30 * 60_000;
const COMPACT_DUE_MS = 120_000;
const JOB_LEASE_MS = 5 * 60_000;
const PI_REST_MS = 5 * 60_000;
const DEFAULT_COMPACTOR = SONNET_COMPACTOR;

/**
 * The compactor model for `$.model.complete`: the profile's when it is an Anthropic one, exactly as named (an id this
 * Claude Code does not know runs as its family's alias: claude-model.ts), else `haiku`.
 */
export function compactorModel(dir: string, host: HostCompactor | null = null): { model: string; effort?: string } {
  return inSessionModel(readProfileConfig(dir, host).compactor);
}

/**
 * A profile without a `compactor` of its own follows the host's setting (`host`). `chosen` is then true for a Claude model:
 * the host's Claude summaries run on Claude Code on every engine. An engine that writes its own summaries keeps doing so
 * under any other host model, or none.
 */
function readProfileConfig(dir: string, host: HostCompactor | null): { compactor: { provider?: unknown; model?: unknown; thinking?: unknown } | undefined; runner: CompactorRunner | null; chosen: boolean } {
  try {
    const path = join(dir, "config.json");
    const raw = existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : {};
    if (raw?.compactor === undefined) return { compactor: host ?? { ...DEFAULT_COMPACTOR }, runner: parseRunner(raw?.compactorRunner), chosen: isClaudeCompactor(host) };
    return { compactor: raw?.compactor, runner: parseRunner(raw?.compactorRunner), chosen: compactorChosen(raw) };
  } catch {
    return { compactor: { ...DEFAULT_COMPACTOR }, runner: null, chosen: false };
  }
}

function inSessionModel(c: { provider?: unknown; model?: unknown; thinking?: unknown } | undefined): { model: string; effort?: string } {
  const anthropic = c?.provider === "anthropic" && typeof c.model === "string" && /^claude-/.test(c.model);
  const t = typeof c?.thinking === "string" ? c.thinking : "";
  const effort = t === "minimal" ? "low" : ["low", "medium", "high", "xhigh", "max"].includes(t) ? t : undefined;
  const model = anthropic && claudeFamily(c!.model as string) ? (c!.model as string) : undefined;
  return model ? { model, ...(effort ? { effort } : {}) } : { model: "haiku" };
}

export interface CompactorPlan {
  runner: CompactorRunner;
  why: RunnerWhy;
  /** The bot's own setting when this engine cannot take it (`"engine"` on Claude Code): read as automatic. */
  ignored?: CompactorRunner;
  /** What the pi runner sends: the profile's compactor verbatim (thinking "medium" when it names none). */
  pi: { provider: string; model: string; thinking: string };
  /** What the in-session runner (and a pi fallback) sends: compactorModel(). */
  inSession: { model: string; effort?: string };
  /** An engine with its own completion, on a Claude compactor (why "anthropic"): the model its Claude route runs. */
  claude?: ClaudeCompactor;
}

/** Where the next summary runs and on what (compactor-runner.ts), from the profile's config.json and the host default. */
export function compactorPlan(dir: string, host: CompactorRunner | null, ownEngine = false, hostCompactor: HostCompactor | null = null): CompactorPlan {
  const { compactor, runner: bot, chosen } = readProfileConfig(dir, hostCompactor);
  const c = compactor && typeof compactor.provider === "string" && typeof compactor.model === "string" ? compactor : undefined;
  const { runner, why } = resolveRunner({ bot, compactor: c ?? DEFAULT_COMPACTOR, host, ownEngine, compactorChosen: chosen });
  return {
    runner,
    why,
    ...(bot && !botRunner(bot, ownEngine) ? { ignored: bot } : {}),
    pi: c
      ? { provider: c.provider as string, model: c.model as string, thinking: typeof c.thinking === "string" ? c.thinking : "medium" }
      : { ...DEFAULT_COMPACTOR },
    inSession: inSessionModel(c ?? DEFAULT_COMPACTOR),
    ...(ownEngine && why === "anthropic" && c
      ? { claude: { model: c.model as string, thinking: typeof c.thinking === "string" ? c.thinking : "medium" } }
      : {}),
  };
}

/** The profile's Anthropic compactor model id (`claude-sonnet-5-5`), if it names one: what a job's cost is priced at. */
export function compactorModelId(dir: string, host: HostCompactor | null = null): string | undefined {
  const { compactor: c } = readProfileConfig(dir, host);
  return isClaudeCompactor(c) ? (c!.model as string) : undefined;
}

/** Typed before and back in the queue to be typed again: Claude Code may have it already (DS3). */
export function retypable(i: InboxItem): boolean {
  return i.state === "queued" && (i.typed ?? 0) > 0;
}

export class MemoryHost {
  readonly memory: Memory;
  /** The inbox journal: messages not yet in the log (the bridge delivers them and moves their state). */
  items: InboxItem[] = [];
  readonly receipts = new Set<string>();
  /**
   * `prompt`: the running turn's prompt. `stopped`: the prompt of a turn that ended unanswered (Stop, an error). Stopped
   * before any answer, Claude Code takes that prompt out of the conversation and puts it back in the composer, where the
   * next typed text would join it: it is cleared before the next typing.
   */
  readonly turn = { running: false, since: 0, compactDue: false, endedAt: 0, prompt: "", stopped: "" };
  /** The Claude compactor as Claude Code takes it: the exact version, or what stands in for one it refuses. */
  private readonly claudeModels: SummaryModel;
  readonly jobs = new Map<string, { job: CcJob; takenAt: number; fallbackFrom?: CompactorRunner; done: (r: CcJobResult) => void }>();
  /** What the bot wrote in the running turn, until the log has it (turn-text.ts). */
  protected readonly written: TurnText;
  private readonly listeners = new Set<(e: CcEvent) => void>();
  private readonly scan: ReturnType<typeof setInterval>;
  private settings = readSettings({});
  closed = false;
  private readonly pi: PiRunner;
  /** pi failed: summaries run in-session until then. */
  private piRestUntil = 0;
  /** The Claude routes that failed: each is left alone until then (`error`: why). */
  private readonly claudeRests = new Map<string, { until: number; error: string }>();
  /** The chat was told no Claude route works; told again only after it has worked once. */
  private claudeTold = false;
  private lastPlan: CompactorPlan | null = null;
  private warnedPlan = "";

  protected constructor(
    readonly bot: string,
    readonly dir: string,
    readonly turns: Turns,
    readonly opts: CcEngineOptions,
  ) {
    const warn = (s: string) => this.warn(s);
    this.memory = turns.memory;
    this.pi = opts.pi ?? spawnPiRunner();
    this.claudeModels = new SummaryModel(() => ({ dir: this.opts.botDir, env: this.opts.env ?? process.env }), opts.sonnets);
    this.loadSettings();
    for (const e of this.memory.root) if (e.receipt) this.receipts.add(e.receipt);
    this.loadInbox();
    this.written = new TurnText(dir);
    this.scan = setInterval(() => {
      if (!this.idle()) return;
      try {
        this.received(() => this.turns.between());
      } catch (error) {
        warn(`cc ${bot}: ${(error as Error).message}`);
      }
    }, 1000);
    (this.scan as { unref?: () => void }).unref?.();
  }

  onEvent(listener: (e: CcEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
  emit(e: CcEvent) {
    if (!this.closed && e.type === "step") this.written.add(e.answer, e.partial === true);
    if (!this.closed && e.type === "complete") this.written.end();
    for (const l of this.listeners) l(e);
  }
  /** The daemon log, and the bot's chat (a notification row, as pi-optchat's warnings). */
  warn(text: string) {
    this.opts.warn?.(text);
    this.emit({ type: "warning", text });
  }

  setEnv(env: NodeJS.ProcessEnv) {
    this.opts.env = env;
  }


  private loadSettings() {
    try {
      this.settings = readSettings(JSON.parse(readFileSync(join(this.dir, "config.json"), "utf8")));
    } catch {
      this.settings = readSettings({});
    }
  }

  // ------------------------------------------------------------------ prompts

  /** The bot's skills (skills.ts), as its prompt lists them; the app offers each as /skill:<name>. */
  skills(): CcSkill[] {
    const env = this.opts.env ?? process.env;
    return ccBotSkills({
      pluginSkillsDir: this.opts.skillsDir,
      botDir: this.opts.botDir,
      profileDir: this.dir,
      optchatHome: dirname(dirname(this.dir)),
      piAgentDir: env.PI_CODING_AGENT_DIR?.trim() || join(env.HOME || homedir(), ".pi", "agent"),
      home: env.HOME || homedir(),
    });
  }

  /**
   * The turn's system prompt, as pi-optchat composes it for a bot: OptChat's rules, the skills (as pi lists them:
   * skills.ts), the host section, AGENTS.md (the profile's, last: it changes most often).
   */
  systemPrompt(): string {
    this.loadSettings();
    // The turn context's standing instructions (engine/turn-context.ts), with the skills as pi lists them.
    return standingInstructions(this.dir, this.memory, this.settings, this.opts.env ?? process.env, { skills: formatCcSkills(this.skills()) });
  }

  // ------------------------------------------------------------------ compaction jobs

  private hostRunner(): CompactorRunner | null {
    if (this.opts.hostRunner) return this.opts.hostRunner();
    try {
      return readBotsSettings(process.env).compactorRunner;
    } catch {
      return null;
    }
  }

  private hostCompactor(): HostCompactor | null {
    if (this.opts.hostCompactor) return this.opts.hostCompactor();
    try {
      return compactorOfPick(readBotsSettings(process.env).models.compaction);
    } catch {
      return null;
    }
  }

  private plan(): CompactorPlan {
    // An engine with its own completion (caps.complete, given as ownCompactor) summarises on it unless the bot itself
    // asks for pi (shared/compactor-runner.ts).
    const plan = compactorPlan(this.dir, this.hostRunner(), !!this.opts.ownCompactor, this.hostCompactor());
    this.lastPlan = plan;
    if (plan.ignored && this.warnedPlan !== `ignored:${plan.ignored}`) {
      this.warnedPlan = `ignored:${plan.ignored}`;
      this.warn(`cc ${this.bot}: compactorRunner "${plan.ignored}" needs an engine with its own completion (such as Antigravity); read as automatic`);
    }
    // A non-Claude model kept in-session by the bot's own setting runs as a Claude family: say so once, not silently.
    const key = `${plan.runner}:${plan.pi.provider}/${plan.pi.model}:${plan.inSession.model}`;
    if (!this.opts.ownCompactor && plan.runner === "in-session" && plan.why === "bot" && !(plan.pi.provider === "anthropic" && /^claude-/.test(plan.pi.model)) && this.warnedPlan !== key) {
      this.warnedPlan = key;
      this.warn(
        `cc ${this.bot}: compactor ${plan.pi.provider}/${plan.pi.model} runs in-session as ${plan.inSession.model} (compactorRunner "in-session"; set "pi" or remove it to use that model)`,
      );
    }
    return plan;
  }

  /** One summary attempt on the planned runner; pi's failure falls back to the TUI (logged) and rests pi a while. */
  private async attempt(plan: CompactorPlan, system: string, prompt: CcJob["prompt"], signal: AbortSignal): Promise<CcJobResult> {
    const own = this.opts.ownCompactor;
    const inSession = (fallbackFrom?: CompactorRunner) =>
      own ? this.runOwn(own, system, prompt, signal, fallbackFrom) : this.runInSession(plan.inSession, system, prompt, signal, fallbackFrom);
    if (plan.runner === "engine" && plan.claude && own) return this.runClaude(own, plan.claude, system, prompt, signal);
    if (plan.runner !== "pi") return inSession();
    if (Date.now() < this.piRestUntil) return inSession("pi");
    const model = `${plan.pi.provider}/${plan.pi.model}`;
    let error: string;
    try {
      const r = await this.pi({ ...plan.pi, system, prompt: prompt.map((b) => b.text).join("\n\n"), cwd: this.dir }, signal);
      if ("text" in r) {
        this.logUsage({ runner: "pi", model: r.model || model, usage: r.usage ?? null });
        // pi-run summaries count in the chat's cost too (CU1): pi's own usage, priced by pi.
        const u = (r.usage && typeof r.usage === "object" ? r.usage : {}) as { input?: number; output?: number; cacheRead?: number; cacheWrite?: number; cost?: { total?: number } };
        const num = (x: unknown) => (typeof x === "number" && Number.isFinite(x) && x >= 0 ? x : 0);
        const total = u.cost?.total;
        this.countCompaction(
          { input_tokens: num(u.input), output_tokens: num(u.output), cache_read_input_tokens: num(u.cacheRead), cache_creation_input_tokens: num(u.cacheWrite) },
          typeof total === "number" && Number.isFinite(total) && total >= 0 ? total : null,
          r.model || model,
          "pi",
        );
        return { text: r.text };
      }
      error = r.error + (r.status ? ` (status ${r.status})` : "");
    } catch (e) {
      if (signal.aborted) throw e;
      error = String((e as Error)?.message ?? e);
    }
    const rest = this.opts.piRestMs ?? PI_REST_MS;
    this.piRestUntil = Date.now() + rest;
    const fallback = this.opts.ownCompactor ? "engine" : "in-session";
    const where = this.opts.ownCompactor ? `on ${this.opts.ownCompactor.label}` : "in-session";
    this.warn(`cc ${this.bot}: pi compactor failed (${model}): ${error.slice(0, 300)}; running ${where} for ${Math.round(rest / 60_000)} min`);
    this.appendLog("compactor-runner.jsonl", { t: new Date().toISOString(), runner: "pi", model, fallback, restMs: rest, error: error.slice(0, 2000) });
    return inSession("pi");
  }

  /**
   * A Claude compactor on an engine with its own completion (CR1): its Claude routes in order. Each rests as pi does after
   * a failure, so a limit costs one failed call per rest. None left: the engine's own summary model; the chat hears
   * that once (until a route works again), the profile's compactor-runner.jsonl every failure. A route that is not on
   * this computer at all is passed over without a word while there is another.
   */
  private async runClaude(own: OwnCompactor, c: ClaudeCompactor, system: string, prompt: CcJob["prompt"], signal: AbortSignal): Promise<CcJobResult> {
    const all = own.claude ?? [];
    const here = all.filter((r) => !r.missing?.());
    const routes = here.length ? here : all;
    const failed = (name: string, error: string, next: string) => {
      const rest = this.opts.piRestMs ?? PI_REST_MS;
      this.claudeRests.set(name, { until: Date.now() + rest, error });
      this.appendLog("compactor-runner.jsonl", { t: new Date().toISOString(), runner: "claude", route: name, model: c.model, fallback: next, restMs: rest, error: error.slice(0, 2000) });
    };
    for (const [k, route] of routes.entries()) {
      if (Date.now() < (this.claudeRests.get(route.name)?.until ?? 0)) continue;
      let error: string;
      try {
        const missing = route.missing?.();
        const r = missing ? { error: missing } : await route.run(c, system, prompt, signal);
        if ("text" in r) {
          const model = r.model ?? route.label(c) ?? c.model;
          const costUsd = typeof r.costUsd === "number" && Number.isFinite(r.costUsd) && r.costUsd >= 0 ? r.costUsd : null;
          if (r.tokens) this.emit({ type: "extra-usage", tokens: r.tokens, costUsd, model, engine: r.engine });
          this.logUsage({ runner: "engine", model, usage: r.tokens ?? null, costUsd });
          this.claudeTold = false;
          return { text: r.text };
        }
        error = r.error;
      } catch (e) {
        if (signal.aborted) throw e;
        error = String((e as Error)?.message ?? e);
      }
      failed(route.name, error, routes[k + 1]?.name ?? "engine");
    }
    if (!this.claudeTold) {
      this.claudeTold = true;
      const where = `${own.label}${own.model() ? ` (${own.model()})` : ""}`;
      const why = routes.length ? routes.map((r) => `${r.name}: ${(this.claudeRests.get(r.name)?.error ?? "").slice(0, 300)}`).join("; ") : `${own.label} has no way to run ${c.model}`;
      this.warn(`cc ${this.bot}: summaries on ${c.model} could not run (${why}); they run on ${where} until it can`);
    }
    return this.runOwn(own, system, prompt, signal);
  }

  /** The Claude route the next summary takes (not missing, not resting), as the status shows it; undefined: none. */
  private claudeLabel(c: ClaudeCompactor): string | undefined {
    const now = Date.now();
    for (const r of this.opts.ownCompactor?.claude ?? []) {
      const label = r.missing?.() || now < (this.claudeRests.get(r.name)?.until ?? 0) ? undefined : r.label(c);
      if (label) return label;
    }
    return undefined;
  }

  /** A summary on the engine's own completion; its tokens count in the chat's usage (no price: the owner's plan). */
  private async runOwn(own: OwnCompactor, system: string, prompt: CcJob["prompt"], signal: AbortSignal, fallbackFrom?: CompactorRunner): Promise<CcJobResult> {
    const r = await own.run(system, prompt.map((b) => b.text).join("\n\n"), signal);
    if ("text" in r) {
      const model = r.model ?? own.model() ?? null;
      if (r.tokens) this.emit({ type: "extra-usage", tokens: r.tokens, costUsd: null, model, engine: own.label });
      this.logUsage({ runner: "engine", model, usage: r.tokens ?? null, costUsd: null, ...(fallbackFrom ? { fallbackFrom } : {}) });
    }
    return r;
  }

  private appendLog(file: string, line: unknown) {
    try {
      appendFileSync(join(this.dir, file), JSON.stringify(line) + "\n", { mode: 0o600 });
    } catch {}
  }
  /** What each compaction cost, per runner (in-session: Claude Code's report, plan usage; pi: pi's usage with $ cost). */
  private logUsage(entry: { runner: CompactorRunner; model: unknown; usage: unknown; costUsd?: number | null; pricedAs?: string | null; fallbackFrom?: CompactorRunner }) {
    this.appendLog("compactor-usage.jsonl", { t: new Date().toISOString(), ...entry });
  }

  async compress(input: Compression, signal: AbortSignal): Promise<string> {
    const plan = this.plan();
    const system = compactorPrompt(this.opts.env ?? process.env);
    const accepted = Math.max(NODE, this.settings.summaryAcceptBytes ?? NODE);
    return writeLine(input, accepted, async (prompt) => {
      const r = await this.attempt(plan, system, prompt, signal);
      if ("text" in r) return r.text;
      // Whatever ran first, the last to fail is the engine's own summary model, or the bot's own session.
      const own = this.opts.ownCompactor;
      const model = own ? own.model() : plan.inSession.model;
      throw new CompactorError(`Compactor (${own?.label ?? "Claude Code"}): ${r.error}`, r.status, r.retryAfterMs, model);
    });
  }

  /** One summary in the bot's own Claude Code session, on the model named, or what stands in for it (claude-model.ts). */
  private async runInSession(c: CompactorPlan["inSession"], system: string, prompt: CcJob["prompt"], signal: AbortSignal, fallbackFrom?: CompactorRunner): Promise<CcJobResult> {
    const run = (model: string) =>
      this.runJob({ id: randomUUID(), model, ...(c.effort ? { effort: c.effort } : {}), maxTokens: 16_000, system, prompt }, signal, fallbackFrom);
    const failed: CcJobResult[] = [];
    try {
      return await this.claudeModels.run(c.model, async (model) => {
        const r = await run(model);
        if ("text" in r) return r;
        failed.unshift(r);
        throw new Error(`${r.error}${r.status ? ` (status ${r.status})` : ""}`);
      });
    } catch (error) {
      if (failed[0] && !signal.aborted) return failed[0];
      throw error;
    }
  }

  private runJob(job: CcJob, signal: AbortSignal, fallbackFrom?: CompactorRunner): Promise<CcJobResult> {
    return new Promise((resolve, reject) => {
      const abort = () => {
        this.jobs.delete(job.id);
        reject((signal as AbortSignal & { reason?: unknown }).reason ?? new Error("aborted"));
      };
      if (signal.aborted) return abort();
      signal.addEventListener("abort", abort, { once: true });
      this.jobs.set(job.id, {
        job,
        takenAt: 0,
        ...(fallbackFrom ? { fallbackFrom } : {}),
        done: (r) => {
          signal.removeEventListener("abort", abort);
          this.jobs.delete(job.id);
          resolve(r);
        },
      });
    });
  }

  /** Jobs for the TUI: new ones, and ones a TUI took but never answered (it restarted). */
  takeJobs(max = 4): CcJob[] {
    const now = Date.now();
    const out: CcJob[] = [];
    for (const j of this.jobs.values()) {
      if (out.length >= max) break;
      if (j.takenAt && now - j.takenAt < JOB_LEASE_MS) continue;
      j.takenAt = now;
      out.push(j.job);
    }
    return out;
  }

  finishJob(id: string, result: CcJobResult): boolean {
    const j = this.jobs.get(id);
    if (!j) return false;
    j.done(result);
    return true;
  }

  get pendingJobs() {
    return this.jobs.size;
  }

  /**
   * A compaction's cost for the chat's figures (server/cc/usage.ts), priced from pi's catalog unless the runner gave its
   * price (`costUsd`, e.g. a pi runner's `usage.cost.total`). `ran` is the model it ran on, or Claude Code's alias when
   * that is all it said (priced as the profile's model). `inRun`: Claude Code counted it in the session's cost itself.
   */
  countCompaction(tokens: CcTokens, costUsd: number | null, ran: string | null, engine = "Claude Code", inRun = false): { costUsd: number | null; pricedAs: string | null } {
    const id = ran && /^claude-/.test(ran) ? ran : undefined;
    const family = claudeFamily(ran ?? compactorModel(this.dir, this.hostCompactor()).model) ?? undefined;
    const compactor = compactorModelId(this.dir, this.hostCompactor());
    const named = compactor && this.claudeModels.exact(compactor);
    // A dated id (`claude-haiku-4-5-20251001`) is priced as the profile's name for it.
    const priced = costUsd === null ? anthropicPrice(id && !(named && id.startsWith(`${named}-`)) ? id : named, family, this.opts.env ?? process.env) : null;
    const cost = costUsd ?? (priced ? priceOf(tokens, priced.price) : null);
    this.emit({ type: "extra-usage", tokens, costUsd: cost, model: id ?? priced?.id ?? ran, engine, ...(inRun ? { inRun } : {}) });
    return { costUsd: cost, pricedAs: priced?.id ?? null };
  }

  // ------------------------------------------------------------------ inbox (pi-optchat's pending-inputs.json)

  private get inboxFile() {
    return join(this.dir, "pending-inputs.json");
  }
  private loadInbox() {
    try {
      const saved = JSON.parse(readFileSync(this.inboxFile, "utf8"));
      if (Array.isArray(saved)) this.items = saved.filter((i) => i && typeof i.id === "string" && typeof i.text === "string" && !this.receipts.has(i.id));
    } catch {}
    // One in its turn (the TUI goes on through a daemon restart) stays submitted: that turn's log receipts it, and it
    // is never typed again. One being typed goes again (unless the transcript shows it: deliverStep).
    for (const i of this.items) if (i.state !== "submitted") i.state = "queued";
  }

  /**
   * A new TUI: the messages whose turn died with the old one go into memory as unanswered (pi-optchat's
   * Inbox.recover), so the bot sees them and they are not answered twice; one typed and not seen goes again. What the
   * bot had written in that turn follows them: the chat showed it, and no transcript has the text it was cut off at.
   */
  recoverInbox() {
    for (const i of this.items) {
      if (i.state !== "submitted") {
        i.state = "queued";
        continue;
      }
      if (!this.receipts.has(i.id)) this.memory.append("user", i.text, i.date, i.id);
      this.receipts.add(i.id);
      this.deliveryLog({ ev: "recovered", id: i.id });
    }
    this.items = this.items.filter((i) => i.state !== "submitted");
    this.saveInbox();
    for (const text of this.written.take()) this.memory.append("talk", text, undefined, cutReceipt(randomUUID()));
  }
  /**
   * The end of the log that cut-off turns left (recoverInbox): the inbox messages nothing answered (other notices may
   * stand between), and what the bot had written.
   */
  private cutOff() {
    const messages: { text: string; receipt: string }[] = [];
    const texts: string[] = [];
    for (let i = this.memory.root.length - 1; i >= 0; i--) {
      const { kind, text, receipt } = this.memory.root[i]!;
      if (isCut(this.memory.root[i])) texts.unshift(unmarked(text));
      else if (kind === "talk" || kind === "tool") break;
      else if (kind === "user" && receipt) messages.unshift({ text, receipt });
    }
    return { messages, texts };
  }
  saveInbox() {
    const tmp = `${this.inboxFile}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(this.items), { mode: 0o600 });
    renameSync(tmp, this.inboxFile);
  }

  /**
   * A message for the bot (the app, bot-dm, a room). The same id twice is delivered once. It is kept as it will be
   * typed (deliver.ts typedText: normalised, a leading `/` or `!` guarded), so the logged message matches it.
   */
  enqueue(text: string, id: string = randomUUID()): string {
    if (this.receipts.has(id) || this.items.some((i) => i.id === id)) return id;
    const typed = typedText(text, id, join(this.dir, "inbox-long"));
    if (!typed.trim()) return id;
    this.items.push({ id, text: typed, date: new Date().toISOString(), state: "queued", typed: 0 });
    this.saveInbox();
    this.deliveryLog({ ev: "queued", id, bytes: Buffer.byteLength(typed) });
    this.wake();
    return id;
  }

  /** Whether a message id was sent before: `waiting` in the inbox, `done` logged with its receipt, else null. */
  known(id: string): "waiting" | "done" | null {
    return this.items.some((i) => i.id === id) ? "waiting" : this.receipts.has(id) ? "done" : null;
  }

  /** Drops a message still waiting (not yet typed into the TUI). */
  cancel(id: string): boolean {
    const before = this.items.length;
    this.items = this.items.filter((i) => i.id !== id || i.state === "submitted" || i.state === "delivering");
    if (this.items.length === before) return false;
    this.saveInbox();
    this.deliveryLog({ ev: "canceled", id });
    return true;
  }

  /** An item's text while it is in the inbox (queued, being typed, or in its turn and not yet logged). */
  itemText(id: string): string | undefined {
    return this.items.find((i) => i.id === id)?.text;
  }

  /** One line per delivery step in the profile's cc-delivery.jsonl. */
  deliveryLog(o: Record<string, unknown>) {
    try {
      appendFileSync(join(this.dir, "cc-delivery.jsonl"), JSON.stringify({ t: new Date().toISOString(), bot: this.bot, ...o }) + "\n", { mode: 0o600 });
    } catch {}
  }

  get queued() {
    return this.items.length;
  }

  idle(now = Date.now()) {
    if (this.turn.running && now - this.turn.since > BUSY_TURN_MS) this.turn.running = false;
    if (this.turn.compactDue && now - this.turn.endedAt > COMPACT_DUE_MS) this.turn.compactDue = false;
    return !this.turn.running && !this.turn.compactDue;
  }
  get running() {
    return this.turn.running;
  }

  /** Runs `f` (room blocks going into memory) and keeps the receipts of what it appended. */
  received<T>(f: () => T): T {
    const before = this.memory.root.length;
    const r = f();
    for (const e of this.memory.root.slice(before)) if (e.receipt) this.receipts.add(e.receipt);
    return r;
  }

  /** Where summaries run now: the runner, why, the model; while pi rests after a failure, until when. */
  compactorStatus() {
    const plan = this.lastPlan ?? compactorPlan(this.dir, this.hostRunner(), !!this.opts.ownCompactor, this.hostCompactor());
    return {
      runner: plan.runner,
      why: plan.why,
      model:
        plan.runner === "pi"
          ? `${plan.pi.provider}/${plan.pi.model}`
          : ((plan.claude ? this.claudeLabel(plan.claude) : undefined) ??
            this.opts.ownCompactor?.model() ??
            this.claudeModels.shown(plan.inSession.model)),
      ...(this.piRestUntil > Date.now() ? { piRestingUntil: new Date(this.piRestUntil).toISOString() } : {}),
    };
  }

  /**
   * The newest log entries (messages, tool calls and their results), for the app's history of a reopened chat. A user
   * message that came through the inbox keeps its receipt: the id it was sent with (the app's clientMessageId).
   */
  recent(limit = 400): Array<{ i: number; kind: Kind; text: string; date: string; receipt?: string }> {
    return this.memory.root
      .filter((e) => e.kind === "user" || e.kind === "talk" || e.kind === "tool" || e.kind === "echo")
      .slice(-limit)
      .map((e) => ({ i: e.i, kind: e.kind, text: e.text, date: e.date, ...(e.receipt ? { receipt: e.receipt } : {}) }));
  }

  /**
   * The turn's transcript from the mods (/append): logged, each inbox item in it receipted and out of the journal.
   * `unacked`: an item logged that was typed and never acked (its hook lost or late: DS3), before it is reported merged.
   */
  append(raw: unknown, unacked: (item: InboxItem) => void): { ids: number[]; total: number } {
    const ids: number[] = [];
    this.loadSettings();
    // The profile's Tool digest: the turn's calls, results and commentary go through pi-optchat's run log as one entry.
    const digest = this.settings.toolDigest;
    if (digest) this.turns.start(true);
    // A user message as sent: without Claude Code's pasted_content wrapping (a long or multi-line typed text).
    const messages = ((raw ?? []) as AppendEntry[])
      .filter((m) => typeof m?.text === "string" && m.text.trim())
      .map((m) => (m.kind === "user" && m.text.includes("pasted_content") ? { ...m, text: plainPrompt(m.text) } : m));
    // Folded into the turn (SDK runtime; Claude Code's compaction leaves it out): in at the end of the call it was
    // taken at (after that call's result), by the call's id, as the model saw it. Otherwise after the turn (below).
    for (const i of this.items.filter((i) => i.state === "submitted" && i.folded && i.after)) {
      const result = messages.findIndex((m) => m.kind === "echo" && m.call === i.after);
      const at = result >= 0 ? result : messages.findIndex((m) => m.kind === "tool" && m.call === i.after);
      if (at >= 0) messages.splice(at + 1, 0, { kind: "user", text: i.text, receipt: i.id, ...(i.takenAt ? { date: i.takenAt } : {}) });
    }
    this.written.clear();
    const cut = this.cutOff();
    const unanswered = cut.messages;
    for (let k = 0; k < messages.length; k++) {
      let m = messages[k]!;
      // A user message that is an inbox item carries its id as the receipt, then leaves the journal.
      // Submitted, or typed and not acked (its hook lost or late: DS3): the logged message is that item's, so it
      // is receipted and never typed again.
      const item =
        m.kind === "user" && m.receipt
          ? this.items.find((i) => i.id === m.receipt)
          : m.kind === "user"
          ? (this.items.find((i) => i.state === "submitted" && sameText(m.text, i.text)) ??
            this.items.find((i) => (i.state === "delivering" || retypable(i)) && sameText(m.text, i.text)))
          : undefined;
      // Its turn was cut off and recoverInbox logged it: a resumed session's transcript still has it, memory only once.
      const recovered = m.kind === "user" && !item ? unanswered.findIndex((e) => e.receipt === m.receipt || sameText(m.text, e.text)) : -1;
      if (recovered >= 0) {
        this.deliveryLog({ ev: "logged-before", id: unanswered.splice(recovered, 1)[0]!.receipt });
        if (digest && k === messages.length - 1) this.turns.flush();
        continue;
      }
      // Likewise what the bot had written in it, up to the next message (from there on the same words are new ones):
      // of a text the transcript has more of than the chat had shown, the rest.
      if (m.kind === "user") cut.texts = [];
      const had = m.kind === "talk" ? cut.texts.findIndex((t) => m.text.startsWith(t) || t.startsWith(m.text)) : -1;
      if (had >= 0) {
        const rest = m.text.slice(cut.texts.splice(had, 1)[0]!.length).trim();
        if (rest) messages[k] = m = { ...m, text: rest };
        else {
          if (digest && k === messages.length - 1) this.turns.flush();
          continue;
        }
      }
      if (item && item.state !== "submitted") {
        unacked(item);
        this.deliveryLog({ ev: "logged-unacked", id: item.id, typed: item.typed });
        this.emit({ type: "merged", id: item.id, text: item.text });
      }
      // Logged as the item's text (the same, or by its delivery id: as it was sent).
      if (item && m.text !== item.text) messages[k] = m = { ...m, text: item.text };
      if (digest) {
        const before = this.memory.root.length;
        k = digestWrite(this.turns, messages, k, item?.id);
        if (k === messages.length - 1) this.turns.flush();
        for (let i = before; i < this.memory.root.length; i++) ids.push(i);
      } else ids.push(this.memory.append(m.kind, m.kind === "echo" ? cap(m.text) : m.text, m.date, item?.id).i);
      if (item) {
        this.receipts.add(item.id);
        this.items = this.items.filter((i) => i !== item);
        this.saveInbox();
      }
    }
    // Folded into the turn (SDK runtime) and not in its compaction: logged after it, never lost or twice.
    for (const i of this.items.filter((i) => i.state === "submitted" && i.folded)) {
      ids.push(this.memory.append("user", i.text, i.date, i.id).i);
      this.receipts.add(i.id);
      this.deliveryLog({ ev: "folded-logged", id: i.id });
    }
    if (this.items.some((i) => i.folded)) {
      this.items = this.items.filter((i) => !(i.state === "submitted" && i.folded));
      this.saveInbox();
    }
    // A turn stopped before any answer: Claude Code dropped its prompt, so the compaction did not carry it. Logged
    // as sent (as pi logs a stopped run), it leaves the journal.
    if (this.turn.stopped && !this.turn.running) {
      for (const i of this.items.filter((i) => i.state === "submitted")) {
        ids.push(this.memory.append("user", i.text, i.date, i.id).i);
        this.receipts.add(i.id);
        this.deliveryLog({ ev: "stopped", id: i.id });
      }
      this.items = this.items.filter((i) => i.state !== "submitted");
      this.saveInbox();
    }
    this.turn.compactDue = false;
    // The turn is logged: room talk handed over during it goes in, and the profile is committed (turn.ts).
    void this.received(() => this.turns.end());
    return { ids, total: this.memory.root.length };
  }

  /**
   * The view for the mods (/view): after the pending summaries when `settle` (ms) is given; 202 if they did not settle.
   * With it the rest of the turn context a turn's prompt needs (engine/turn-context.ts): the previous exchange from the
   * log, and the view and exchange as one text (`context`).
   */
  async view(settle: string | null): Promise<{ status: number; json: unknown }> {
    const ctx = await this.turnContext(settle === null ? 0 : Math.min(Number(settle) || 20_000, 60_000));
    if (settle !== null && !ctx.settled) return { status: 202, json: { settled: false, pending: this.memory.pending } };
    return { status: 200, json: {
      settled: ctx.settled,
      view: ctx.view,
      bytes: this.memory.size,
      total: this.memory.root.length,
      previous: ctx.previous,
      // The log ends with a text a turn was cut off at: a resumed session does not have it.
      cutOff: isCut(this.memory.root.at(-1)),
      context: contextText(ctx),
      // For a view mod loaded before the turn context (a TUI that outlived the daemon's update).
      previousExchange: this.settings.previousExchange,
      previousExchangeBytes: this.settings.previousExchangeKB * 1000,
    } };
  }

  /**
   * The turn context now, but the message (engine/turn-context.ts): the view after the pending summaries, waiting up to
   * `waitMs` (0: the view as it is, `settled` false only when summaries are pending), the standing instructions and
   * the previous exchange as the profile's settings say.
   */
  async turnContext(waitMs: number): Promise<TurnContextSource> {
    this.loadSettings();
    const { message: _, ...ctx } = await turnContext({ memory: this.memory, dir: this.dir, settings: this.settings, env: this.opts.env ?? process.env, skills: formatCcSkills(this.skills()), waitMs });
    return ctx;
  }


  /** A compaction job's answer from the TUI (/job), with what it cost as Claude Code reported it. */
  jobAnswer(body: any): boolean {
    const r: CcJobResult =
      typeof body.text === "string"
        ? { text: body.text, ...(typeof body.model === "string" ? { model: body.model } : {}) }
        : { error: String(body.error ?? "no reply"), ...(typeof body.status === "number" ? { status: body.status } : {}), ...(typeof body.retryAfterMs === "number" ? { retryAfterMs: body.retryAfterMs } : {}) };
    // What each compaction cost, as Claude Code reported it (plan usage; cache reads show the shared prefix).
    if (body.usage && typeof body.usage === "object") {
      const from = this.jobs.get(String(body.id ?? ""))?.fallbackFrom;
      const given = typeof body.costUsd === "number" && Number.isFinite(body.costUsd) && body.costUsd >= 0 ? (body.costUsd as number) : null;
      const priced = this.countCompaction(body.usage, given, typeof body.model === "string" ? body.model : null, "Claude Code", given === null);
      this.logUsage({ runner: "in-session", model: body.model ?? null, usage: body.usage, ...priced, ...(from ? { fallbackFrom: from } : {}) });
    }
    return this.finishJob(String(body.id ?? ""), r);
  }

  /** The memory's tools for the model (zoom, date, search_memory), as the mods' /tool calls them. */
  tool(body: any): { text: string; isError?: boolean } {
    const a = body.arguments ?? {};
    try {
      const text =
        body.name === "zoom"
          ? this.memory.zoom(Number(a.id), Number(a.n))
          : body.name === "date"
            ? this.memory.date(Number(a.id))
            : body.name === "search_memory"
              ? this.memory.search(String(a.query), a.limit === undefined ? undefined : Number(a.limit))
              : null;
      return text === null ? { isError: true, text: `unknown tool ${body.name}` } : { text };
    } catch (error) {
      return { isError: true, text: (error as Error).message };
    }
  }

  /**
   * A (re)started engine session (the TUI's /hello): what its turn died with is logged, its unanswered jobs go again,
   * no turn runs. The inbox's size.
   */
  restarted(): number {
    this.recoverInbox();
    for (const j of this.jobs.values()) j.takenAt = 0;
    Object.assign(this.turn, { running: false, compactDue: false, prompt: "", stopped: "" });
    this.emit({ type: "session", restarted: true });
    return this.items.length;
  }

  /** A message was queued: the engine side may deliver it now. */
  protected wake() {}
  /** Closing: the engine side stops first. A promise: its process is gone when it resolves, and close waits for it. */
  protected stopping(): void | Promise<void> {}

  async close() {
    if (this.closed) return;
    this.closed = true;
    clearInterval(this.scan);
    const stopped = this.stopping();
    for (const j of [...this.jobs.values()]) j.done({ error: "engine closed", status: 503 });
    await Promise.all([Promise.resolve(stopped).catch(() => {}), this.turns.close().catch(() => {})]);
  }
}

/** A log entry from the view mod; a call (tool) and its result (echo) carry the call's id, name, input and result. */
interface AppendEntry {
  kind: Kind;
  text: string;
  name?: string;
  input?: unknown;
  call?: string;
  result?: string;
  isError?: boolean;
  /** A folded message put in by append itself: its inbox item's id, and when it was taken. */
  receipt?: string;
  date?: string;
}

/**
 * Writes `messages[k]` to pi-optchat's RunLog as the pi message it stands for (a talk with the calls after it is one
 * assistant message); returns the index of the last entry taken. An echo with no call (a background task's notice) is
 * logged as it is.
 */
function digestWrite(log: Turns, messages: AppendEntry[], k: number, receipt?: string): number {
  const m = messages[k]!;
  const timestamp = Date.now();
  const assistant = (content: unknown[]) => ({ role: "assistant", content, stopReason: content.some((c: any) => c.type === "toolCall") ? "toolUse" : "stop", timestamp }) as never;
  const call = (e: AppendEntry) => ({ type: "toolCall", id: e.call, name: e.name, arguments: e.input ?? {} });
  const isCall = (e: AppendEntry | undefined) => e?.kind === "tool" && typeof e.call === "string";
  if (m.kind === "user") log.write({ role: "user", content: m.text, timestamp: m.date ? Date.parse(m.date) : timestamp } as never, receipt);
  else if (m.kind === "talk" || isCall(m)) {
    const content: unknown[] = m.kind === "talk" ? [{ type: "text", text: m.text }] : [call(m)];
    while (isCall(messages[k + 1])) content.push(call(messages[++k]!));
    log.write(assistant(content));
  } else if (m.kind === "echo" && typeof m.call === "string")
    log.write({ role: "toolResult", toolCallId: m.call, toolName: m.name ?? "", content: [{ type: "text", text: m.result ?? m.text }], isError: m.isError === true, timestamp } as never);
  else {
    log.flush();
    log.memory.append(m.kind, m.kind === "echo" ? cap(m.text) : m.text);
  }
  return k;
}

/** True when a profile already has a log (for "has history" checks without opening it). */
export function hasMemory(dir: string) {
  return existsSync(join(dir, "main")) && readdirSync(join(dir, "main")).some((f) => f.endsWith(".jsonl"));
}

/** A summary's usage (MemoryHost's `extra-usage`) as an engine reports it: the provider adds it to the chat's ledger. */
export function compactionUsage(e: Extract<CcEvent, { type: "extra-usage" }>): EngineUsage {
  const n = (x: unknown) => (typeof x === "number" && Number.isFinite(x) && x >= 0 ? x : 0);
  return {
    kind: "compaction",
    input: n(e.tokens.input_tokens),
    output: n(e.tokens.output_tokens),
    cacheRead: n(e.tokens.cache_read_input_tokens),
    cacheWrite: n(e.tokens.cache_creation_input_tokens),
    costUsd: e.costUsd,
    model: e.model,
    engine: e.engine,
    ...(e.inRun ? { inRun: true } : {}),
    raw: e.tokens,
  };
}
