/**
 * Paseo provider `optchat-codex`: a bot whose chat runs on OpenAI Codex (`codex app-server --stdio`, the owner's
 * own Codex sign-in) with OptChat memory (engine.ts) and one persistent Codex thread per bot.
 *
 * Follows server/agy/provider.ts: bot-dm, group rooms, schedules, previews, history replay/search, rewind,
 * queueing, mid-turn steering (`turn/steer`), Stop (`turn/interrupt`), usage/rate-limits, and live models
 * (`model/list`, including `persistent` reasoning effort) all work through the shared contract.
 */
import { join, resolve } from "node:path";
import {
  negotiateProviderCapabilities,
  type ProviderConnection,
  type ProviderEvent,
  type ProviderInput,
  type ProviderRegistration,
} from "@getpaseo/plugin/server/provider";
import { EngineError, ledgerTokens, type EngineAccepted, type EngineEvent } from "../engine/contract";
import { commandList, promptText, resolveBot } from "../cc/provider";
import { openingHistory, readBotHistory } from "../cc/history-page";
import { searchBotHistory } from "../cc/history-search";
import { ccToolDetail } from "../cc/tool-detail";
import { CcUsageLedger, summaryKey } from "../cc/usage";
import { isBotTraffic } from "../cc/deliver";
import { skillCommandText, skillPrompt, type CcSkill } from "../cc/skills";
import { addHidden, ccPersistence, hiddenOf, listCcSessions, rewindRange, shown, type Hidden } from "../cc/sessions";
import { OPTCHAT_COMMAND, optchatCommand, withProfileLock } from "../cc/profile-tools";
import { CODEX_PROVIDER_ID } from "../../shared/engines";
import { classify, codexStatus, type Env } from "./cli";
import type { CodexEngine, CodexHost } from "./engine";
import { codexModels, pickerModels, type CodexModel } from "./models";

export const CODEX_PROVIDER = CODEX_PROVIDER_ID;

const CAPABILITIES = [
  "prompt.message",
  "prompt.image",
  "prompt.steer",
  "prompt.command",
  "session.persistence",
  "session.configure",
  "session.list",
  "session.revert.conversation",
  "session.search",
  "session.history",
  "permission",
] as const;

/** Fallback reasoning efforts when `model/list` could not be read. */
const LEVELS = [
  { id: "low", label: "Low" },
  { id: "medium", label: "Medium" },
  { id: "high", label: "High" },
  { id: "xhigh", label: "Extra high" },
  { id: "max", label: "Max" },
  { id: "ultra", label: "Ultra" },
  { id: "persistent", label: "Persistent" },
];

export interface CodexProviderDeps {
  host: CodexHost;
  botsRoot: string;
  optchatHome: string;
  warn?: (s: string) => void;
  skillsDir?: string;
  /** The live model list (default: `codex app-server` `model/list`, cached 10 min). */
  models?: (env: Env) => Promise<CodexModel[]>;
  /** Binary and version check (default: `codexStatus`). */
  status?: (env: Env) => ReturnType<typeof codexStatus>;
  /** Every turn end of a bot's engine, chat open or not: rate-limit auto-resume records 429s here. */
  onTurnEnd?: (bot: string, e: Extract<EngineEvent, { type: "turn.end" }>) => void;
}

function refinedKind(kind: string | undefined, why: string): string | undefined {
  if (kind === "auth" || kind === "rate-limit" || !why || /ENOENT|not installed|spawn/i.test(why)) return kind;
  const said = classify(why);
  return said === "auth" ? "auth" : said === "quota" ? "rate-limit" : kind;
}

/** A turn's error for the chat, in words the owner can act on. */
export function codexTurnError(e: Extract<EngineEvent, { type: "turn.end" }>): string {
  const why = e.error?.message ?? e.detail ?? "";
  switch (refinedKind(e.error?.kind, why)) {
    case "auth":
      return "Codex sign-in expired or is missing. Run `codex login` in a terminal on this computer and sign in again, then resend.";
    case "rate-limit":
      return `Codex quota or rate limit is reached${why ? ` (${why})` : ""}. Check the usage card to see when it resets, or pick another model.`;
    case "unavailable":
      return /ENOENT|not installed|spawn/i.test(why)
        ? "Codex CLI (codex) is not installed on this computer, or not where the bots look for it (set CODEX_BIN)."
        : `Codex stopped during this turn${why ? `: ${why}` : "."}`;
    case "protocol":
      return `Codex answered in a way the bot did not expect${why ? `: ${why}` : "."}`;
    default:
      return why ? `Codex: ${why}` : "Codex stopped on an error.";
  }
}

export function undeliveredText(error: EngineError): string {
  const kind = refinedKind(error.kind, error.message);
  if (kind === "auth" || kind === "rate-limit") {
    return codexTurnError({ type: "turn.end", turn: "", reason: "error", error: { kind, message: error.message } });
  }
  if (/ENOENT|spawn|not installed/i.test(error.message)) {
    return codexTurnError({ type: "turn.end", turn: "", reason: "error", error: { kind: "unavailable", message: error.message } });
  }
  return error.message;
}

type TimelineItem = Extract<ProviderEvent, { type: "timeline.item" }>["item"];

interface Session {
  id: string;
  bot: string;
  cwd: string;
  profileDir: string;
  engine: CodexEngine;
  env: Env;
  model?: string;
  effort?: string;
  waiting: string[];
  steered: Set<string>;
  undelivered: Set<string>;
  current: string | null;
  step: number;
  asks: Set<string>;
  commands: string;
  hidden: Hidden;
}

interface Bridge {
  engine: CodexEngine;
  off: () => void;
  chats: Map<string, string>;
  turn: string | null;
}

/** Caches `model/list` for 10 minutes (retries after 1 minute on failure). */
function modelCache(warn: (s: string) => void) {
  let at = 0;
  let list: CodexModel[] | null = null;
  let pending: Promise<CodexModel[]> | null = null;
  let failedAt = 0;
  return {
    now: () => list,
    async get(env: Env): Promise<CodexModel[]> {
      const age = Date.now() - at;
      if (list && age < 10 * 60_000) return list;
      if (!list && failedAt && Date.now() - failedAt < 60_000) return [];
      pending ??= codexModels(env)
        .then((l) => {
          list = l;
          at = Date.now();
          return l;
        })
        .catch((error) => {
          failedAt = Date.now();
          warn(`codex models: ${(error as Error).message}`);
          return list ?? [];
        })
        .finally(() => {
          pending = null;
        });
      return pending;
    },
  };
}

export function createCodexProvider(deps: CodexProviderDeps): ProviderRegistration {
  const warn = deps.warn ?? (() => {});
  const cache = modelCache(warn);
  const shared: CodexProviderDeps & { models: (env: Env) => Promise<CodexModel[]>; catalogue: () => CodexModel[] | null } = {
    ...deps,
    models: deps.models ?? ((env) => cache.get(env)),
    catalogue: () => cache.now(),
  };
  return {
    id: CODEX_PROVIDER,
    label: "Codex",
    description: "OptChat bots on your own OpenAI Codex sign-in (persistent threads)",
    async status() {
      const s = await (deps.status ?? codexStatus)(process.env);
      if (s.problem) return { available: false, diagnostic: s.problem };
      if (s.warning) warn(s.warning);
      return { available: true };
    },
    async connect(request) {
      if (!request.versions.includes(1)) throw new Error("Provider protocol version 1 is required");
      return connection(shared, negotiateProviderCapabilities(request.capabilities, CAPABILITIES));
    },
  };
}

function connection(
  deps: CodexProviderDeps & { models: (env: Env) => Promise<CodexModel[]>; catalogue: () => CodexModel[] | null },
  capabilities: readonly string[],
): ProviderConnection {
  const listeners = new Set<(event: ProviderEvent) => void>();
  const sessions = new Map<string, Session>();
  const owner = new Map<string, string>();
  const bridges = new Map<string, Bridge>();
  const warn = deps.warn ?? (() => {});
  let closed = false;

  const emit = (event: ProviderEvent) => {
    if (!closed) for (const l of listeners) l(event);
  };
  const holder = (bot: string, id: string) =>
    [...sessions.values()].find((o) => o.bot === bot && (o.waiting.includes(id) || o.steered.has(id) || o.undelivered.has(id)));
  const current = (b: Bridge, bot: string) => (b.turn ? b.chats.get(b.turn) : undefined) ?? owner.get(bot);

  const ledgers = new Map<string, CcUsageLedger>();
  const ledger = (bot: string) => {
    let l = ledgers.get(bot);
    if (!l) ledgers.set(bot, (l = new CcUsageLedger(join(deps.host.botDir(bot), "usage.json"))));
    return l;
  };

  const route = (b: Bridge, bot: string, e: EngineEvent): string | undefined => {
    switch (e.type) {
      case "turn.start": {
        const sender = e.message !== null ? holder(bot, e.message) : undefined;
        const to = sender?.id ?? owner.get(bot);
        b.turn = e.turn;
        if (to) b.chats.set(e.turn, to);
        return to;
      }
      case "turn.input":
        return (e.message !== null ? holder(bot, e.message)?.id : undefined) ?? b.chats.get(e.turn);
      case "text":
      case "thinking":
      case "tool":
      case "turn.end":
        return b.chats.get(e.turn);
      case "permission":
      case "usage":
        return (e.turn ? b.chats.get(e.turn) : undefined) ?? current(b, bot);
      case "permission.done":
        return [...sessions.values()].find((o) => o.bot === bot && o.asks.has(e.id))?.id;
      case "session":
      case "notice":
        return current(b, bot);
    }
  };

  const bridgeFor = (bot: string, engine: CodexEngine): Bridge => {
    const had = bridges.get(bot);
    if (had?.engine === engine) return had;
    if (had) closeBridge(bot);
    const b: Bridge = { engine, off: () => {}, chats: new Map(), turn: null };
    b.off = engine.session.on((e) => {
      const to = route(b, bot, e);
      if (e.type === "turn.end") {
        b.chats.delete(e.turn);
        if (b.turn === e.turn) b.turn = null;
        deps.onTurnEnd?.(bot, e);
      }
      const s = to ? sessions.get(to) : undefined;
      if (s && s.engine === engine) onEngine(s, e);
    });
    bridges.set(bot, b);
    return b;
  };
  const closeBridge = (bot: string) => {
    const b = bridges.get(bot);
    if (!b) return;
    bridges.delete(bot);
    b.off();
  };

  const configEvent = async (s: Session): Promise<ProviderEvent> => {
    const list = await deps.models(s.env);
    const models = pickerModels(list, s.model);
    const levels = models.find((m) => m.id === s.model)?.thinkingOptions ?? (list.length ? [] : LEVELS);
    return {
      type: "session.config",
      sessionId: s.id,
      config: { model: s.model, thinkingOption: s.effort, models, modes: [], thinkingOptions: levels, settings: [] },
    };
  };

  const engineFor = (bot: string, profileDir: string, env: Env, cwd: string) =>
    deps.host.engine(bot, profileDir, {
      env: env as NodeJS.ProcessEnv,
      warn,
      botDir: resolve(cwd),
      skillsDir: deps.skillsDir,
      catalogue: deps.catalogue,
      models: deps.models,
    });

  const own = (s: Session) => {
    owner.set(s.bot, s.id);
    s.engine.setRun({ model: s.model, effort: s.effort });
  };

  const publishCommands = (s: Session) => {
    let skills: CcSkill[] = [];
    try {
      skills = s.engine.skills();
    } catch (error) {
      warn(`codex ${s.bot}: skills: ${(error as Error).message}`);
    }
    const commands = commandList(skills);
    const json = JSON.stringify(commands);
    if (json === s.commands) return;
    s.commands = json;
    emit({ type: "session.commands", sessionId: s.id, commands });
  };

  /**
   * Every chat of the bot onto `engine` (the host's open one): the bridge, and the model of the chat that shows the
   * bot's turns.
   */
  const follow = (bot: string, engine: CodexEngine) => {
    for (const o of sessions.values()) if (o.bot === bot) o.engine = engine;
    bridgeFor(bot, engine);
    const shower = sessions.get(owner.get(bot) ?? "");
    if (shower) engine.setRun({ model: shower.model, effort: shower.effort });
    engine.resume();
  };

  /**
   * The bot's open engine, for a message from this chat. The one the chat had may be closed: another engine host took
   * the bot's profile (an engine switch, or the bot's old chat on another engine opened again; 17 Dec: "the engine
   * session is closed" after a switch to Antigravity). The host then opens a new one and every chat of the bot moves
   * to it (follow): a closed engine is never sent to. One reopening per bot; messages wait for it in order.
   */
  const reopening = new Map<string, Promise<CodexEngine>>();
  const live = (s: Session): Promise<CodexEngine> => {
    if (!s.engine.closed && deps.host.engines.get(s.bot) === s.engine) return Promise.resolve(s.engine);
    let p = reopening.get(s.bot);
    if (!p) {
      p = engineFor(s.bot, s.profileDir, s.env, s.cwd)
        .then((engine) => {
          follow(s.bot, engine);
          return engine;
        })
        .finally(() => reopening.delete(s.bot));
      reopening.set(s.bot, p);
    }
    return p;
  };

  async function command(s: Session, id: string, args: string) {
    const note = (level: "info" | "error", message: string) =>
      emit({ type: "timeline.item", sessionId: s.id, item: { type: "notification", id: `cmd-${id}`, level, message } });
    try {
      const mine = [...sessions.values()].filter((o) => o.bot === s.bot);
      note(
        "info",
        await optchatCommand(args, {
          bot: s.bot,
          profileDir: s.profileDir,
          memory: s.engine.memory,
          usage: ledger(s.bot).usage(s.id),
          busy: mine.some((o) => o.current || o.waiting.length) || !s.engine.idle() || s.engine.queued > 0,
          reopen: async (swap) => {
            await deps.host.close(s.bot);
            await withProfileLock(s.profileDir, s.bot, swap);
            follow(s.bot, await engineFor(s.bot, s.profileDir, s.env, s.cwd));
          },
        }),
      );
    } catch (error) {
      note("error", (error as Error).message);
    }
    emit({ type: "session.prompt_result", sessionId: s.id, clientMessageId: id, result: { type: "completed" } });
  }

  function onEngine(s: Session, e: EngineEvent) {
    const item = (it: TimelineItem) => emit({ type: "timeline.item", sessionId: s.id, item: it, timestamp: new Date().toISOString() });
    switch (e.type) {
      case "turn.start": {
        const id = e.message;
        const ours = id !== null && s.waiting.includes(id);
        s.current = ours ? id : (id ?? `t-${Date.now().toString(36)}`);
        s.step = 0;
        s.waiting = s.waiting.filter((w) => w !== id);
        if (id !== null && s.steered.delete(id)) {
          emit({ type: "session.turn", sessionId: s.id, turnId: id, state: "started" });
        } else if (!ours) {
          const text = e.text ?? "";
          item({ type: "user_message", id: `u-${s.current}`, text, ...(id ? { clientMessageId: id } : {}), revertToken: { turn: s.current! } });
          emit({ type: "session.turn", sessionId: s.id, turnId: s.current!, state: "started" });
        }
        return;
      }
      case "turn.input": {
        const id = e.message;
        if (id !== null && (s.steered.has(id) || s.waiting.includes(id))) return merged(s, id);
        const rowId = id ?? `${s.current ?? "t"}-${Date.now().toString(36)}`;
        item({ type: "user_message", id: `u-${rowId}`, text: e.text ?? "", ...(id ? { clientMessageId: id } : {}), revertToken: { turn: s.current ?? rowId } });
        return;
      }
      case "text":
        if (s.current) item({ type: "assistant_message", id: `a-${s.current}-${e.final ? s.step++ : s.step}`, text: e.text });
        return;
      case "thinking":
        if (s.current && !e.final) item({ type: "reasoning", id: `r-${s.current}-${e.block}`, text: e.text });
        return;
      case "tool":
        if (!s.current) return;
        item({
          type: "tool_call",
          id: `c-${e.id}`,
          callId: e.id,
          name: e.name,
          detail: ccToolDetail({ name: e.name, input: e.input, output: e.output, done: e.phase === "done", isError: e.isError }),
          ...(e.phase === "running"
            ? { status: "running", error: null }
            : e.isError
              ? { status: "failed", error: e.output ?? "failed" }
              : { status: "completed", error: null }),
        } as never);
        return;
      case "usage": {
        const l = ledger(s.bot);
        const u = e.usage;
        if (u.rateLimits) {
          l.limits(u.rateLimits as never);
          return;
        }
        const raw = (u.raw ?? {}) as { contextUsed?: number; contextSize?: number };
        let usage;
        if (u.kind === "turn" && (typeof raw.contextUsed === "number" || typeof raw.contextSize === "number")) {
          usage = l.run(s.id, {
            run: `codex-${s.bot}-${s.engine.session.threadId() ?? "t"}`,
            tokens: ledgerTokens(u),
            context: { window: raw.contextSize, tokens: raw.contextUsed },
          });
        } else {
          usage = l.extra(s.id, ledgerTokens(u), u.costUsd ?? 0, summaryKey(u));
        }
        emit({ type: "session.usage", sessionId: s.id, ...(s.current ? { turnId: s.current } : {}), usage });
        return;
      }
      case "permission":
        s.asks.add(e.id);
        emit({
          type: "session.permission",
          sessionId: s.id,
          request: {
            id: e.id,
            name: e.tool,
            kind: "tool",
            title: e.title ?? `Allow ${e.tool}?`,
            ...(e.description ? { description: e.description } : {}),
            input: JSON.parse(JSON.stringify(e.input ?? {})),
            actions: [
              { id: "allow", label: "Allow", behavior: "allow", variant: "primary" },
              { id: "deny", label: "Deny", behavior: "deny", variant: "danger" },
            ],
          },
        });
        return;
      case "permission.done":
        if (s.asks.delete(e.id)) emit({ type: "session.permission_resolved", sessionId: s.id, permissionId: e.id });
        return;
      case "notice":
        item({
          type: "notification",
          id: `w-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
          level: e.level === "info" ? "info" : "error",
          message: e.text,
        } as never);
        return;
      case "turn.end":
        if (!s.current) return;
        if (e.reason === "refused") {
          emit({
            type: "session.turn",
            sessionId: s.id,
            turnId: s.current,
            state: "failed",
            error: { message: `The model refused${e.detail ? `: ${e.detail}` : " this request."}` },
          });
        } else if (e.reason === "error") {
          emit({ type: "session.turn", sessionId: s.id, turnId: s.current, state: "failed", error: { message: codexTurnError(e) } });
        } else {
          emit({ type: "session.turn", sessionId: s.id, turnId: s.current, state: e.reason === "stopped" ? "canceled" : "completed" });
        }
        s.current = null;
        return;
      default:
        return;
    }
  }

  function merged(s: Session, id: string) {
    s.steered.delete(id);
    if (!s.waiting.includes(id)) return;
    s.waiting = s.waiting.filter((w) => w !== id);
    emit({ type: "session.turn", sessionId: s.id, turnId: id, state: "completed" });
  }

  function undelivered(s: Session, id: string, reason: string) {
    s.undelivered.add(id);
    const steered = s.steered.delete(id);
    if (!steered && !s.waiting.includes(id)) return;
    s.waiting = s.waiting.filter((w) => w !== id);
    if (!steered) emit({ type: "session.turn", sessionId: s.id, turnId: id, state: "failed", error: { message: reason } });
    emit({ type: "session.notice", sessionId: s.id, notice: { id: `undelivered-${id}`, severity: "error", title: "Message not delivered", description: reason } });
  }

  function deliver(s: Session, text: string, id: string) {
    const b = bridgeFor(s.bot, s.engine);
    b.engine.session.send({ id, parts: [{ type: "text", text }] }).then(
      (a: EngineAccepted) => {
        const now = sessions.get(s.id);
        if (a.accepted === "before" && now) merged(now, id);
      },
      (error: unknown) => {
        const now = sessions.get(s.id);
        if (now && error instanceof EngineError) undelivered(now, id, undeliveredText(error));
        else if (now && !closed) warn(`codex ${s.bot}: ${(error as Error).message}`);
      },
    );
    b.engine.resume();
  }

  async function open(input: Extract<ProviderInput, { type: "session.open" }>) {
    const { bot, profileDir } = resolveBot(input.config.cwd, deps.botsRoot, deps.optchatHome);
    const env: Env = { ...process.env, ...input.config.env };
    const engine = await engineFor(bot, profileDir, env, input.config.cwd);
    const s: Session = {
      id: input.sessionId,
      bot,
      cwd: resolve(input.config.cwd),
      profileDir,
      engine,
      env,
      model: input.config.model || undefined,
      effort: input.config.thinkingOption || undefined,
      waiting: [],
      steered: new Set(),
      undelivered: new Set(),
      current: null,
      step: 0,
      asks: new Set(),
      commands: "",
      hidden: hiddenOf(input.persistence),
    };
    sessions.set(s.id, s);
    bridgeFor(bot, engine);
    own(s);
    emit({
      type: "session.opened",
      requestId: input.requestId,
      sessionId: s.id,
      capabilities,
      restoration: "core",
      persistence: ccPersistence(bot, s.hidden),
      title: input.config.title,
      cwd: s.cwd,
    });
    emit(await configEvent(s));
    publishCommands(s);
    const known = ledger(bot).usage(s.id);
    if (known) emit({ type: "session.usage", sessionId: s.id, usage: known });
    // Without a replay the chat keeps the rows it has; whether there are older ones shows when they are asked for.
    let older = true;
    if (input.history === "replay") {
      const page = await openingHistory({ persistence: ccPersistence(bot, s.hidden), botsRoot: deps.botsRoot, optchatHome: deps.optchatHome }, () => engine.memory.root.length);
      older = page.older;
      for (const row of page.rows) emit({ type: "timeline.item", sessionId: s.id, ...row });
    }
    emit({ type: "session.ready", requestId: input.requestId, sessionId: s.id, older });
    engine.resume();
  }

  async function prompt(input: Extract<ProviderInput, { type: "session.prompt" }>) {
    const s = sessions.get(input.sessionId)!;
    const p = input.prompt;
    const fail = (message: string) =>
      emit({ type: "session.prompt_result", sessionId: s.id, clientMessageId: p.clientMessageId, result: { type: "failed", error: { message } } });
    try {
      await live(s);
    } catch (error) {
      return fail((error as Error).message);
    }
    if (!sessions.has(s.id)) return;
    publishCommands(s);
    let text: string;
    let display: string;
    if (p.input.type === "command") {
      const { name, arguments: args } = p.input;
      if (name === OPTCHAT_COMMAND.name) return void command(s, p.clientMessageId, args);
      if (name === "compact") {
        void s.engine.session
          .compact()
          .then((ok) => {
            const message = ok
              ? "Started Codex thread compaction."
              : "No active Codex thread to compact yet (OptChat manages memory between turns).";
            emit({ type: "timeline.item", sessionId: s.id, item: { type: "notification", id: `n-${p.clientMessageId}`, level: "info", message } as never });
          })
          .catch((error: Error) => {
            emit({ type: "timeline.item", sessionId: s.id, item: { type: "notification", id: `n-${p.clientMessageId}`, level: "error", message: error.message } as never });
          })
          .finally(() => {
            emit({ type: "session.prompt_result", sessionId: s.id, clientMessageId: p.clientMessageId, result: { type: "completed" } });
          });
        return;
      }
      const skill = name.startsWith("skill:") ? s.engine.skills().find((k) => k.name === name.slice(6)) : undefined;
      if (!skill) return fail(`Unknown command: /${name}`);
      try {
        text = skillPrompt(skill, args);
      } catch (error) {
        return fail(`Cannot read the skill ${skill.name}: ${(error as Error).message}`);
      }
      display = `/${name}${args.trim() ? ` ${args.trim()}` : ""}`;
    } else {
      text = promptText(p.input.content, s.profileDir);
      if (!text) return fail("The message is empty.");
      display = text;
    }
    const turnId = p.clientMessageId;
    const known = s.engine.known(turnId);
    if (known) {
      const result = known === "waiting" && s.waiting.includes(turnId) ? { type: "turn" as const, turnId } : { type: "completed" as const };
      emit({ type: "session.prompt_result", sessionId: s.id, clientMessageId: turnId, result });
      return;
    }
    const row = { type: "user_message" as const, id: `u-${turnId}`, text: skillCommandText(display) || display, clientMessageId: turnId, revertToken: { turn: turnId } };
    if (p.delivery === "steer") {
      const active = s.waiting.at(-1) ?? s.current;
      if (!active) return fail("No turn is running to steer into.");
      own(s);
      emit({ type: "timeline.item", sessionId: s.id, item: row });
      s.steered.add(turnId);
      deliver(s, text, turnId);
      emit({ type: "session.prompt_result", sessionId: s.id, clientMessageId: turnId, result: { type: "steer", turnId: active } });
      return;
    }
    own(s);
    emit({ type: "timeline.item", sessionId: s.id, item: row });
    s.waiting.push(turnId);
    deliver(s, text, turnId);
    emit({ type: "session.prompt_result", sessionId: s.id, clientMessageId: turnId, result: { type: "turn", turnId } });
    emit({ type: "session.turn", sessionId: s.id, turnId, state: "started" });
  }

  async function dispatch(input: ProviderInput) {
    switch (input.type) {
      case "catalog": {
        const list = await deps.models(process.env);
        emit({ type: "catalog", requestId: input.requestId, catalog: { models: pickerModels(list), modes: [], thinkingOptions: list.length ? [] : LEVELS } });
        return;
      }
      case "session.configure": {
        const s = sessions.get(input.sessionId)!;
        const { model, thinkingOption } = input.changes;
        if (model !== undefined) s.model = model || undefined;
        if (thinkingOption !== undefined) s.effort = thinkingOption || undefined;
        emit(await configEvent(s));
        emit({ type: "request.completed", requestId: input.requestId });
        if (owner.get(s.bot) === s.id) s.engine.setRun({ model: s.model, effort: s.effort });
        return;
      }
      case "sessions":
        emit({ type: "sessions", requestId: input.requestId, sessions: listCcSessions(input, deps.botsRoot, deps.optchatHome, deps.host.engines.keys(), "codex") });
        return;
      case "session.history":
        // Older rows as the person scrolls up: a page of the bot's log, read only (history-page.ts).
        try {
          const page = await readBotHistory({ ...input, botsRoot: deps.botsRoot, optchatHome: deps.optchatHome });
          emit({ type: "session.history", requestId: input.requestId, page });
        } catch (error) {
          emit({ type: "request.failed", requestId: input.requestId, error: { message: (error as Error).message } });
        }
        return;
      case "session.search":
        try {
          const messages = await searchBotHistory({ ...input, botsRoot: deps.botsRoot, optchatHome: deps.optchatHome });
          emit({ type: "session.search", requestId: input.requestId, messages });
        } catch (error) {
          emit({ type: "request.failed", requestId: input.requestId, error: { message: (error as Error).message } });
        }
        return;
      case "session.revert": {
        const s = sessions.get(input.sessionId)!;
        try {
          if (input.scope !== "conversation") throw new Error("Codex bots rewind the conversation only.");
          if (s.current || s.waiting.length) throw new Error("Cannot rewind while a turn is running.");
          s.hidden = addHidden(s.hidden, rewindRange(input.token, s.engine.memory.root));
        } catch (error) {
          emit({ type: "request.failed", requestId: input.requestId, error: { message: (error as Error).message } });
          return;
        }
        emit({ type: "session.persistence", sessionId: s.id, persistence: ccPersistence(s.bot, s.hidden) });
        emit({ type: "request.completed", requestId: input.requestId });
        return;
      }
      case "session.open":
        try {
          await open(input);
        } catch (error) {
          emit({ type: "request.failed", requestId: input.requestId, error: { message: (error as Error).message } });
        }
        return;
      case "session.prompt":
        await prompt(input);
        return;
      case "session.permission": {
        const s = sessions.get(input.sessionId);
        if (s && s.asks.has(input.permissionId)) {
          const r = input.response;
          try {
            await s.engine.session.permission!(
              input.permissionId,
              r.behavior === "allow"
                ? { allow: true, ...(r.updatedInput ? { input: r.updatedInput } : {}) }
                : { allow: false, ...(r.message ? { message: r.message } : {}) },
            );
          } catch {
            if (s.asks.delete(input.permissionId)) emit({ type: "session.permission_resolved", sessionId: s.id, permissionId: input.permissionId });
          }
        }
        return;
      }
      case "session.interrupt": {
        const s = sessions.get(input.sessionId);
        if (s) {
          const kept: string[] = [];
          for (const id of s.waiting) {
            const text = s.engine.itemText(id);
            if (text !== undefined && isBotTraffic(text)) kept.push(id);
            else if (s.engine.session.cancel(id) || text === undefined) emit({ type: "session.turn", sessionId: s.id, turnId: id, state: "canceled" });
            else kept.push(id);
          }
          s.waiting = kept;
          if (s.current) await s.engine.session.interrupt().catch((error: Error) => warn(`codex ${s.bot}: stop: ${error.message}`));
        }
        emit({ type: "request.completed", requestId: input.requestId });
        return;
      }
      case "session.close": {
        const s = sessions.get(input.sessionId);
        if (s) {
          sessions.delete(s.id);
          if (owner.get(s.bot) === s.id) {
            const next = [...sessions.values()].filter((o) => o.bot === s.bot).at(-1);
            if (next) owner.set(s.bot, next.id);
            else owner.delete(s.bot);
          }
          if (![...sessions.values()].some((o) => o.bot === s.bot)) closeBridge(s.bot);
        }
        emit({ type: "session.closed", sessionId: input.sessionId });
        emit({ type: "request.completed", requestId: input.requestId });
        return;
      }
      default:
        if ("requestId" in input) {
          emit({ type: "request.failed", requestId: input.requestId, error: { message: `Codex bots do not support ${input.type}.` } });
        }
    }
  }

  return {
    version: 1,
    capabilities,
    async send(input) {
      if (closed) throw new Error("Provider connection is closed");
      if ("sessionId" in input && input.type !== "session.open" && !sessions.has(input.sessionId)) {
        throw new Error(`Unknown session: ${input.sessionId}`);
      }
      queueMicrotask(() => void dispatch(input).catch((error) => warn(`codex provider: ${(error as Error).message}`)));
    },
    onEvent(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    async close() {
      closed = true;
      for (const bot of [...bridges.keys()]) closeBridge(bot);
      sessions.clear();
      listeners.clear();
    },
  };
}
