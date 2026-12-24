/**
 * Paseo provider `optchat-cc`: a bot whose chat runs on Claude Code (the user's own login) with OptChat memory.
 *
 * The chat is an ordinary Paseo agent (label bot=<id>), so the app's chat, bot-dm, rooms, previews and push work as
 * for pi bots. A prompt goes into the bot's engine inbox (engine.ts); the bot's Claude Code TUI in herdr takes it
 * (the inbox mod) and reports its steps and tool calls back, which become the agent's timeline here.
 */
import { openingHistory, readBotHistory } from "./history-page";
import { searchBotHistory } from "./history-search";
import { readdirSync, readFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { realDir } from "../data-root.mjs";
import {
  negotiateProviderCapabilities,
  type ProviderConnection,
  type ProviderEvent,
  type ProviderInput,
  type ProviderRegistration,
  type ProviderContent,
  type ProviderCommand,
} from "@getpaseo/plugin/server/provider";
import type { CcEngine, CcHost } from "./engine";
import { CC_SDK_CAPS, CC_TUI_CAPS, ccSession, type CcEngineSession, type CcSessionOptions } from "../engine/cc";
import { EngineError, type EngineAccepted, type EngineEvent } from "../engine/contract";
import { ccProxyFor, findClaude } from "./launch";
import type { CcLaunch } from "./runtime";
import { aliasesOnly, CC_EFFORTS, CcModels, effortOption, modelSource, withModel, type CcModel } from "./models";
import { ccToolDetail } from "./tool-detail";
import { parseTaskNotification, taskNotificationItem } from "./task-notification";
import { CcUsageLedger, summaryKey } from "./usage";
import { isBotTraffic, plainPrompt } from "./deliver";
import { skillCommandText, skillPrompt, type CcSkill } from "./skills";
import { addHidden, ccPersistence, hiddenOf, listCcSessions, rewindRange, shown, type Hidden } from "./sessions";
import { OPTCHAT_COMMAND, optchatCommand, withProfileLock } from "./profile-tools";
import { CC_PROVIDER_ID, readChatSetting } from "../../shared/engines";
import { messageText, uploadedFileText, type MessageContent } from "../engine/turn-context";
import type { IdleStop } from "../engine/idle";

export const CC_PROVIDER = CC_PROVIDER_ID;
/**
 * prompt.steer: a message sent while a turn runs is taken for that turn and goes into the inbox like any other; the
 * engine types it once the TUI is free (it never types into a running turn), so it is answered next.
 * permission: a prompt held in the bot's terminal is a card in the app (and a push); it is answered there.
 * prompt.command: the app's slash commands, as a pi bot's (commandList); /optchat is the profile tools (profile-tools.ts).
 * session.list, session.revert.conversation: sessions.ts. session.search: the whole log, for the app's chat search (history-search.ts).
 * session.history: older pages of the log (history-page.ts); a chat opens with the newest.
 */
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

/** pi-optchat's answer to /compact (its session_before_compact hook), worded for Claude Code. */
const COMPACT_NOTE = "OptChat manages history between turns: it compacts after every turn, so there is nothing to compact now.";

/**
 * The app's slash commands for a bot on Claude Code, as pi offers them to a pi bot: /compact (OptChat answers it, as
 * on pi), /optchat (the profile tools) and /skill:<name> for each skill in the bot's prompt (pi's skill commands). The
 * commands of pi's own packages are pi's.
 */
export function commandList(skills: readonly CcSkill[]): ProviderCommand[] {
  return [
    { name: "compact", description: "Manually compact the session context", argumentHint: "[instructions]" },
    OPTCHAT_COMMAND,
    ...skills.map((k) => ({ name: `skill:${k.name}`, description: k.description })),
  ];
}
/** Every level, for a model whose levels are not known (Claude Code lowers one the model does not take). */
const EFFORTS = CC_EFFORTS.map(effortOption);

export interface CcProviderDeps {
  host: CcHost;
  /** The bot's Claude Code: the TUI or the SDK session, per bot (runtime.ts CcRuntimes). */
  launcher: CcLaunch;
  /** The bots root (~/bots): a bot is a folder there with an .optchat-profile. */
  botsRoot: string;
  /** OPTCHAT_HOME (~/.optchat): profiles live in its profiles/. */
  optchatHome: string;
  warn?: (s: string) => void;
  /** The model list for a bot's folder (or the daemon's default): server/cc/models.ts, live from the Models API. */
  models?: (cwd: string | undefined, env: Record<string, string | undefined>) => Promise<CcModel[]>;
  /** Names the list `models` gives a folder now (CcModels.catalogKey), so the daemon rebuilds its snapshot when it changes. */
  catalogKey?: (cwd: string | undefined, env: Record<string, string | undefined>) => string;
  /** The bots plugin's shared skills folder (plugins/bots/skills), listed in each bot's prompt (skills.ts). */
  skillsDir?: string;
  /** session.interrupt's longest wait before it is acknowledged (tests: short); default STOP_ACK_MS. */
  stopAckMs?: number;
  /** The engine session's waits for Claude Code's turn end after a stop (engine/cc.ts; tests: short). */
  stopTimes?: CcSessionOptions;
  /**
   * Idle-stop (engine/idle.ts): each bot's Claude Code stops when it has been idle for the set time and starts again
   * with its next message; opening a chat no longer starts it. Absent or disabled (the rollback): it starts with the
   * chat and runs until the daemon stops.
   */
  idle?: IdleStop;
  /** Every turn end of a bot's engine, chat open or not: rate-limit auto-resume (server/limits.ts) records its 429s here. */
  onTurnEnd?: (bot: string, e: Extract<EngineEvent, { type: "turn.end" }>) => void;
}

/**
 * session.interrupt's longest wait for the stop before it is acknowledged: under Paseo's own (agent-manager
 * INTERRUPT_SESSION_TIMEOUT_MS, 2 s), so a slow Claude Code never makes a Stop "not acknowledged".
 */
const STOP_ACK_MS = 1_500;

/** The bot and its OptChat profile folder for a chat's cwd, or an error a person can act on. */
export function resolveBot(cwd: string, botsRoot: string, optchatHome: string): { bot: string; profileDir: string } {
  // Real paths on both sides: the old ~/bots is a symlink to DINOBOT_HOME/data/bots for one release.
  const dir = realDir(resolve(cwd));
  if (dirname(dir) !== realDir(botsRoot)) throw new Error(`A Claude Code bot chat runs in a bot folder (${botsRoot}/<bot>), not ${cwd}.`);
  let profile = "";
  try {
    profile = readFileSync(join(dir, ".optchat-profile"), "utf8").trim();
  } catch {}
  if (!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(profile)) throw new Error(`${dir} has no OptChat profile (.optchat-profile).`);
  return { bot: basename(dir), profileDir: join(optchatHome, "profiles", profile) };
}

const IMAGE_EXT: Record<string, string> = { "image/png": "png", "image/jpeg": "jpg", "image/gif": "gif", "image/webp": "webp" };

/**
 * The prompt's text: the turn context's message (engine/turn-context.ts messageText, which pi-optchat logs from too):
 * images kept in the profile (images/<sha256>.<ext>) and named by path, files by Paseo's uploaded-file lines.
 */
export function promptText(content: readonly ProviderContent[], profileDir: string): string {
  return messageText(content as readonly MessageContent[], join(profileDir, "images"));
}

/**
 * A file the person sent, named for the bot as Paseo names it for pi (engine/turn-context.ts uploadedFileText): the
 * daemon reads these lines back as the message's file chips, live and in a reopened chat.
 */
export { uploadedFileText };

const IMAGE_LINE = / ?\n?\[image: (\/[^\n]*?) \(read the file to see it\)\]/g;

/**
 * A logged user message as the person sent it (the inverse of promptText): the text without the image lines, and
 * the images, read back from the profile's images/ (a line naming a file that is not there stays).
 */
export function promptImages(text: string, profileDir: string): { text: string; images: Array<{ data: string; mimeType: string }> } {
  const dir = join(resolve(profileDir), "images") + "/";
  const mimeOf = Object.fromEntries(Object.entries(IMAGE_EXT).map(([mime, ext]) => [ext, mime]));
  const images: Array<{ data: string; mimeType: string }> = [];
  const rest = text.replace(IMAGE_LINE, (line, path: string) => {
    const mimeType = mimeOf[path.slice(path.lastIndexOf(".") + 1)];
    if (!mimeType || !resolve(path).startsWith(dir)) return line;
    try {
      images.push({ data: readFileSync(path).toString("base64"), mimeType });
      return "";
    } catch {
      return line;
    }
  });
  return images.length ? { text: rest.trim(), images } : { text, images };
}

/** What pi-optchat logged for an image before it kept images (its text memory had no bytes or path). */
const PI_IMAGE_PLACEHOLDER = "[image attachment: available in Pi session; text memory does not preserve image bytes]";
/** Shown for each such image in a reopened chat. */
export const IMAGE_NOT_KEPT = "(image not kept)";

/**
 * A logged user message from a bot's time on pi, before images were kept: each placeholder becomes a short note and
 * Pi's resize notes (`[Image: original …]`, about the copy only the Pi session has) go. Other text is left as it is.
 */
export function piImageText(text: string): string {
  if (!text.includes(PI_IMAGE_PLACEHOLDER)) return text;
  return text
    .replace(/\n\n(?:\[Image[ :][^\n]*\]\n)+(?=\[image attachment: )/g, "\n")
    .split(PI_IMAGE_PLACEHOLDER)
    .join(IMAGE_NOT_KEPT)
    .trim();
}

/** The first bot folder (by name) whose .bot.json names an Anthropic API proxy (launch.ts ccProxyFor), if any. */
export function firstProxiedBot(botsRoot: string): string | undefined {
  try {
    for (const name of readdirSync(botsRoot).sort()) {
      if (name.startsWith(".")) continue;
      const dir = join(botsRoot, name);
      if (ccProxyFor(dir, {})) return dir;
    }
  } catch {}
  return undefined;
}

/** Why a turn failed, for the chat: Claude Code's own words when it gave any. */
function turnError(reason: "refusal" | "error", detail: string | undefined): string {
  if (reason === "refusal") return `The model refused${detail ? `: ${detail}` : " this request."}`;
  return detail ? `Claude Code: ${detail}` : "Claude Code stopped on an API error and gave no details.";
}

type TimelineItem = Extract<ProviderEvent, { type: "timeline.item" }>["item"];

/** Why a turn ended in error, for the chat. */
function endError(e: Extract<EngineEvent, { type: "turn.end" }>): string {
  // Claude Code's own session gone (a new TUI said hello: the old one crashed, or its tab closed and started again).
  if (e.error?.kind === "unavailable") return "Claude Code restarted during this turn.";
  // Its end never came (contract rule 1: the next turn started).
  if (e.error?.kind === "protocol") return "Claude Code started another turn before this one ended.";
  return turnError("error", e.detail);
}

/** A log entry as a chat's history reads it. */
export interface LogEntry {
  i: number;
  kind: string;
  text: string;
  date: string;
  receipt?: string;
}

/**
 * Whether no call from before `e` can still get its result: a message sent when nothing ran (after an answer or another
 * message; one steered into a turn follows a call's result). A call cut off earlier stays without one.
 */
export const startsReplay = (e: LogEntry, before: LogEntry | undefined): boolean => e.kind === "user" && (!before || before.kind === "talk" || before.kind === "user");

/**
 * A chat's history from the bot's OptChat log (history-page.ts): its messages, and each `tool` entry
 * (`<name> <input JSON>`) as a finished tool row with the result its `echo` (`<name>: [error] <text>`) logged, paired
 * by name in order, up to the next `startsReplay`. Thinking is not logged, so it does not come back.
 */
export function replayItems(entries: readonly LogEntry[]): Array<{ timestamp: string; item: TimelineItem }> {
  const out: Array<{ timestamp: string; item: TimelineItem }> = [];
  let open: Array<{ name: string; input: unknown; at: number }> = [];
  let before: LogEntry | undefined;
  for (const e of entries) {
    if (e.kind === "note") continue;
    if (startsReplay(e, before)) open = [];
    before = e;
    const id = `m-${e.i}`;
    // The receipt is the id the message was sent with (the prompt's clientMessageId): the app finds its sent message by it.
    if (e.kind === "user") out.push({ timestamp: e.date, item: { type: "user_message", id, text: skillCommandText(e.text) || e.text, ...(e.receipt ? { clientMessageId: e.receipt } : {}), revertToken: { i: e.i } } });
    else if (e.kind === "talk") out.push({ timestamp: e.date, item: { type: "assistant_message", id, text: e.text } });
    else if (e.kind === "tool") {
      const sp = e.text.indexOf(" ");
      const name = sp < 0 ? e.text : e.text.slice(0, sp);
      let input: unknown = null;
      try {
        input = JSON.parse(e.text.slice(sp + 1));
      } catch {}
      open.push({ name, input, at: out.length });
      out.push({ timestamp: e.date, item: { type: "tool_call", id, callId: id, name, detail: ccToolDetail({ name, input, done: true }), status: "completed", error: null } as never });
    } else if (e.kind === "echo") {
      const k = open.findIndex((o) => e.text.startsWith(`${o.name}: `));
      if (k < 0) continue;
      const [o] = open.splice(k, 1);
      const rest = e.text.slice(o!.name.length + 2);
      const isError = rest.startsWith("[error] ");
      const output = isError ? rest.slice(8) : rest;
      const row = out[o!.at]!.item as TimelineItem & { detail: unknown; status: string; error: unknown };
      Object.assign(row, { detail: ccToolDetail({ name: o!.name, input: o!.input, output, done: true, isError }), ...(isError ? { status: "failed", error: output } : {}) });
    }
  }
  return out;
}

interface Session {
  id: string;
  bot: string;
  cwd: string;
  profileDir: string;
  engine: CcEngine;
  env: Record<string, string | undefined>;
  model?: string;
  effort?: string;
  /** Turns Paseo started (prompt sent), oldest first, not yet run by the TUI. */
  waiting: string[];
  /** Messages steered into a turn (prompt.steer), in the inbox: typed, each runs as a turn of its own. */
  steered: Set<string>;
  /** Stop was pressed while these were being typed: each turn gets Esc as soon as Claude Code takes it. */
  stopping: Set<string>;
  /** Messages given up (undelivered, a failed turn and an error notice): one the TUI took after all clears them. */
  undelivered: Set<string>;
  /**
   * The person's messages sent and not yet taken, by id: the text their row shows. The row goes into the chat when
   * Claude Code takes the message (its turn starts, or it is folded into the running turn at a tool call's end), so
   * it sits where the model got it (the prompt result's `row: "on-take"`; Paseo records none at the send).
   */
  rows: Map<string, string>;
  current: string | null;
  step: number;
  /** The running turn's tool calls not yet ended (their rows show running): ended with the turn, as an interrupted
   * tool gets no end of its own. */
  tools: Map<string, { name: string; input: unknown }>;
  /** The permission card for a prompt held in the bot's terminal, until the bot moves on or the owner dismisses it. */
  blocked: string | null;
  /** Tool calls of the SDK runtime waiting for the owner's Allow or Deny (their cards' ids). */
  asks: Set<string>;
  /** The slash commands last sent to the app (JSON), so an unchanged list is not sent again. */
  commands: string;
  /** Log ranges this chat rewound past (sessions.ts); they ride in its persistence. */
  hidden: Hidden;
}

/**
 * A bot's engine behind the engine contract (engine/cc.ts), one per bot for all its chats: the chats share the bot's
 * one Claude Code. `chats` routes each of its turns (by the contract's turn id) to the chat that shows it.
 */
interface Bridge {
  engine: CcEngine;
  session: CcEngineSession;
  off: () => void;
  /** Each running turn's chat (a session id), by turn id. */
  chats: Map<string, string>;
  /** The turn the bot runs now. */
  turn: string | null;
}

/** The folder a catalogue is listed for: a bot's folder, else none (the daemon's default source, else the first bot with a proxy). */
export function catalogCwd(cwd: string | undefined, deps: Pick<CcProviderDeps, "botsRoot" | "optchatHome">): string | undefined {
  let out: string | undefined;
  if (cwd)
    try {
      resolveBot(cwd, deps.botsRoot, deps.optchatHome);
      out = resolve(cwd);
    } catch {}
  // Asked for no bot, and the daemon has no proxy or Claude login of its own: the first bot with a proxy.
  if (!out && !modelSource(undefined, process.env)) out = firstProxiedBot(deps.botsRoot);
  return out;
}

/** The engine a bot's .bot.json `chat` names (part of the catalogue key: an engine switch rebuilds the snapshot). */
function chatEngine(cwd: string | undefined): string {
  if (!cwd) return "";
  try {
    return readChatSetting((JSON.parse(readFileSync(join(cwd, ".bot.json"), "utf8")) as { chat?: unknown }).chat)?.provider ?? "";
  } catch {
    return "";
  }
}

export function createCcProvider(deps: CcProviderDeps): ProviderRegistration {
  // One model list cache for the catalogue key and every connection, so the key names the list a catalogue gets.
  const live = deps.models ? null : new CcModels({ warn: deps.warn });
  const shared: CcProviderDeps = live
    ? { ...deps, models: (cwd, env) => live.list(cwd, env), catalogKey: (cwd, env) => live.catalogKey(cwd, env) }
    : deps;
  return {
    id: CC_PROVIDER,
    // The daemon keeps a folder's catalogue under this key: without one it kept the first list (aliases only, if it was
    // built while the bot had no proxy) until a forced refresh.
    async getCatalogCacheKey(options) {
      const cwd = catalogCwd(options.scope === "workspace" ? options.cwd : undefined, deps);
      const key = shared.catalogKey?.(cwd, process.env);
      return key === undefined ? undefined : `${cwd ?? "(daemon)"} ${chatEngine(cwd)} ${key}`;
    },
    label: "Claude Code",
    description: "OptChat bots on your own Claude Code login",
    async status() {
      return findClaude() ? { available: true } : { available: false, diagnostic: "Claude Code (claude) is not installed on this computer." };
    },
    async connect(request) {
      if (!request.versions.includes(1)) throw new Error("Provider protocol version 1 is required");
      return connection(shared, negotiateProviderCapabilities(request.capabilities, CAPABILITIES));
    },
  };
}

function connection(deps: CcProviderDeps, capabilities: readonly string[]): ProviderConnection {
  const listeners = new Set<(event: ProviderEvent) => void>();
  const sessions = new Map<string, Session>();
  /** The session that shows a bot's turns no chat sent (typed in the terminal, bot DMs): the one opened or prompted last. */
  const owner = new Map<string, string>();
  const bridges = new Map<string, Bridge>();
  /** The session that sent a message (its id in the session's lists), of this bot. */
  const holder = (bot: string, id: string) =>
    [...sessions.values()].find((o) => o.bot === bot && (o.waiting.includes(id) || o.steered.has(id) || o.undelivered.has(id) || o.stopping.has(id)));
  /** The chat of the turn the bot runs now, else the owner: where events outside any turn go. */
  const current = (b: Bridge, bot: string) => (b.turn ? b.chats.get(b.turn) : undefined) ?? owner.get(bot);
  /**
   * The chat an engine event goes to. A turn goes to the chat whose message started it (by the message's id), and every
   * event of that turn to the same chat, by its turn id (contract rule 5): a chat opened or prompted meanwhile (a
   * scheduled run's workspace-naming agent in the same bot folder) neither takes that turn nor its end. Only a turn no
   * chat sent goes to the owner.
   */
  const route = (b: Bridge, bot: string, e: EngineEvent): string | undefined => {
    switch (e.type) {
      case "turn.start": {
        const sender = e.message !== null ? holder(bot, e.message) : undefined;
        const to = sender?.id ?? owner.get(bot);
        b.turn = e.turn;
        if (to) b.chats.set(e.turn, to);
        // The bot runs this turn on its chat's model and effort.
        if (sender) sender.engine.setRun({ model: sender.model, effort: sender.effort });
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
  /** The bot's bridge on this engine: a new one when the engine is new (a profile swap opens another). */
  const bridgeFor = (bot: string, engine: CcEngine): Bridge => {
    const had = bridges.get(bot);
    if (had?.engine === engine) return had;
    if (had) closeBridge(bot);
    const caps = deps.launcher.runtimeOf?.(bot) === "tui" ? CC_TUI_CAPS : CC_SDK_CAPS;
    const b: Bridge = { engine, session: ccSession(bot, engine, deps.launcher, caps, deps.stopTimes), off: () => {}, chats: new Map(), turn: null };
    b.off = b.session.on((e) => {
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
    // The engine is followed for idleness while the daemon runs, with or without a chat open on it.
    deps.idle?.follow(bot, {
      on: (l) => engine.onEvent(() => l({ type: "notice", level: "info", text: "" })),
      park: async () => {
        const now = bridges.get(bot);
        if (now?.engine === engine && now.session.park) return now.session.park();
        if (now || !engine.quiet() || engine.queued > 0 || !deps.launcher.park) return false;
        return deps.launcher.park(bot);
      },
    });
    return b;
  };
  const closeBridge = (bot: string) => {
    const b = bridges.get(bot);
    if (!b) return;
    bridges.delete(bot);
    b.off();
    void b.session.close();
  };
  let closed = false;
  const emit = (event: ProviderEvent) => {
    if (!closed) for (const l of listeners) l(event);
  };
  const warn = deps.warn ?? (() => {});
  /** Each bot's usage ledger (server/cc/usage.ts): the context meter's fill and the chat's cost. */
  const ledgers = new Map<string, CcUsageLedger>();
  const ledger = (bot: string) => {
    let l = ledgers.get(bot);
    if (!l) ledgers.set(bot, (l = new CcUsageLedger(join(deps.host.botDir(bot), "usage.json"))));
    return l;
  };
  // createCcProvider always passes one (the shared list cache).
  const models = deps.models ?? (async () => aliasesOnly());
  const configEvent = async (s: Session): Promise<ProviderEvent> => {
    const list = withModel(await models(s.cwd, s.env), s.model);
    const levels = list.find((m) => m.id === s.model)?.thinkingOptions ?? EFFORTS;
    return { type: "session.config", sessionId: s.id, config: { model: s.model, thinkingOption: s.effort, models: list, modes: [], thinkingOptions: levels, settings: [] } };
  };

  const startTui = (s: Session) =>
    deps.launcher
      // quiet: a TUI on older bot code (after an update) is started again only when the engine has nothing in it.
      .ensure(s.bot, { cwd: s.cwd, stateDir: deps.host.botDir(s.bot), env: s.env, model: s.model, effort: s.effort, quiet: () => s.engine.quiet?.() ?? false, note: warn, systemPrompt: () => s.engine.systemPrompt() })
      .catch((error: Error) => {
        warn(`cc ${s.bot}: ${error.message}`);
        emit({ type: "session.notice", sessionId: s.id, notice: { id: `tui-${Date.now()}`, severity: "error", title: "Claude Code did not start", description: error.message } });
      });

  /** The bot's engine (opened on first use); messages are typed into its TUI (herdr agent prompt): deliver.ts. */
  const engineFor = async (bot: string, profileDir: string, env: Record<string, string | undefined>, cwd: string) => {
    const engine = await deps.host.engine(bot, profileDir, { env, warn, botDir: resolve(cwd), skillsDir: deps.skillsDir });
    if (typeof deps.launcher.delivery === "function") engine.setDelivery(deps.launcher.delivery(bot));
    return engine;
  };

  /**
   * Every chat of the bot onto `engine` (the host's open one): the bridge, and the model of the chat that shows the
   * bot's turns.
   */
  const follow = (bot: string, engine: CcEngine) => {
    for (const o of sessions.values()) if (o.bot === bot) o.engine = engine;
    bridgeFor(bot, engine);
    const shower = sessions.get(owner.get(bot) ?? "");
    if (shower) engine.setRun({ model: shower.model, effort: shower.effort });
  };

  /**
   * The bot's open engine, for a message from this chat. The one the chat had may be closed: another engine host took
   * the bot's profile (an engine switch, or the bot's old chat on another engine opened again; 17 Dec: "the engine
   * session is closed" after a switch to Antigravity). The host then opens a new one and every chat of the bot moves
   * to it (follow): a closed engine is never sent to. One reopening per bot; messages wait for it in order.
   */
  const reopening = new Map<string, Promise<CcEngine>>();
  const live = (s: Session): Promise<CcEngine> => {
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

  /** `/optchat <args>` (profile-tools.ts): its answer is a notice row, as pi-optchat's notify on a pi bot. */
  async function command(s: Session, id: string, name: string, args: string) {
    const note = (level: "info" | "error", message: string) => emit({ type: "timeline.item", sessionId: s.id, item: { type: "notification", id: `cmd-${id}`, level, message } });
    try {
      if (name !== OPTCHAT_COMMAND.name) throw new Error(`Claude Code bots have /${OPTCHAT_COMMAND.name} only.`);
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
            // The engine lets the profile go (memory closed, lock freed), the swap runs under the lock, and every chat
            // of the bot follows the engine opened on the new memory; the TUI's mods re-read engine.json.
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

  /** The chat that shows the bot's turns; the TUI runs on its model and effort. */
  const own = (s: Session) => {
    owner.set(s.bot, s.id);
    // Not while another chat's turn runs: that turn goes on with its chat's (route sets this chat's when its turn starts).
    const b = bridges.get(s.bot);
    const running = b?.turn ? b.chats.get(b.turn) : undefined;
    if (!running || running === s.id) s.engine.setRun({ model: s.model, effort: s.effort });
  };

  const unblock = (s: Session) => {
    if (!s.blocked) return;
    emit({ type: "session.permission_resolved", sessionId: s.id, permissionId: s.blocked });
    s.blocked = null;
  };

  /** The app's slash commands (commandList), sent when they changed (a skill added or removed). */
  const publishCommands = (s: Session) => {
    let skills: CcSkill[] = [];
    try {
      skills = s.engine.skills();
    } catch (error) {
      warn(`cc ${s.bot}: skills: ${(error as Error).message}`);
    }
    const commands = commandList(skills);
    const json = JSON.stringify(commands);
    if (json === s.commands) return;
    s.commands = json;
    emit({ type: "session.commands", sessionId: s.id, commands });
  };

  /** Stops the bot's running turn; it always ends (engine/cc.ts interrupt). Never throws. */
  function stopTurn(s: Session): Promise<void> {
    return bridgeFor(s.bot, s.engine)
      .session.interrupt()
      .catch((error: Error) => warn(`cc ${s.bot}: stop: ${error.message}`));
  }

  function onEngine(s: Session, e: EngineEvent) {
    // The bot moved on: what held it in the terminal was answered there.
    if (e.type === "turn.start" || e.type === "turn.input" || e.type === "text" || e.type === "thinking" || e.type === "tool" || e.type === "turn.end") unblock(s);
    const item = (it: TimelineItem) => emit({ type: "timeline.item", sessionId: s.id, item: it, timestamp: new Date().toISOString() });
    const submitted = (raw: string, engineOwn: boolean, id: string, sentAs?: string) => submittedRow(s, raw, engineOwn, id, sentAs);
    switch (e.type) {
      case "turn.start": {
        const id = e.message;
        const ours = id !== null && s.waiting.includes(id);
        s.current = ours ? id : (id ?? `t-${Date.now().toString(36)}`);
        s.step = 0;
        s.waiting = s.waiting.filter((w) => w !== id);
        if (id !== null && s.stopping.delete(id)) void stopTurn(s);
        if (id !== null && ours) taken(s, id);
        if (id !== null && s.undelivered.delete(id)) {
          // Given up, then taken after all (a late ack): its notice goes, and its turn runs again; that turn's end
          // clears the chat's error (Paseo ignores an end for the failed turn itself). Its row is shown already.
          emit({ type: "session.notice", sessionId: s.id, notice: { id: `undelivered-${id}`, severity: "error", title: "Message not delivered", dismissed: true } });
          emit({ type: "session.turn", sessionId: s.id, turnId: id, state: "started" });
        } else if (id !== null && s.steered.delete(id)) {
          // A steered message the running turn did not take: its own turn starts now, its row first in it.
          emit({ type: "session.turn", sessionId: s.id, turnId: id, state: "started" });
          taken(s, id);
        } else if (!ours) {
          submitted(e.text ?? "", e.origin === "engine", s.current!, id ?? undefined);
          emit({ type: "session.turn", sessionId: s.id, turnId: s.current!, state: "started" });
        }
        return;
      }
      case "turn.input":
        // Into the running turn: its row, and the turn (the person's, say) goes on and ends as it would.
        if (e.message === null) return void submitted(e.text ?? "", e.origin === "engine", `${s.current ?? "t"}-${Date.now().toString(36)}`);
        return merged(s, e.message, e.text ?? "");
      case "text":
        // The same id while the answer streams (partial), as for thinking: Paseo shows only what is new.
        if (s.current) item({ type: "assistant_message", id: `a-${s.current}-${e.final ? s.step++ : s.step}`, text: e.text });
        return;
      case "thinking":
        // The same id with the text grown: Paseo shows only what is new, as one thinking row (as for pi bots). The
        // block's final event repeats its text: nothing new.
        if (s.current && !e.final) item({ type: "reasoning", id: `r-${s.current}-${e.block}`, text: e.text });
        return;
      case "tool":
        if (!s.current) return;
        if (e.phase === "running") s.tools.set(e.id, { name: e.name, input: e.input });
        else s.tools.delete(e.id);
        item({
          type: "tool_call",
          id: `c-${e.id}`,
          callId: e.id,
          name: e.name,
          detail: ccToolDetail({ name: e.name, input: e.input, output: e.output, done: e.phase === "done", isError: e.isError }),
          ...(e.images?.length ? { images: e.images } : {}),
          ...(e.phase === "running" ? { status: "running", error: null } : e.isError ? { status: "failed", error: e.output ?? "failed" } : { status: "completed", error: null }),
        } as never);
        return;
      case "usage": {
        const l = ledger(s.bot);
        const u = e.usage;
        if (u.rateLimits) return void l.limits(u.rateLimits as never);
        // A compaction with no known price still counts its tokens.
        const usage = u.kind === "compaction" ? l.extra(s.id, u.raw as never, u.costUsd ?? 0, summaryKey(u), u.inRun) : l.run(s.id, u.raw as never);
        emit({ type: "session.usage", sessionId: s.id, ...(s.current ? { turnId: s.current } : {}), usage });
        return;
      }
      case "session":
        if (e.state !== "blocked") return;
        // A card, not a notice: Paseo marks the chat for attention and pushes, as for a pi bot's permission request.
        unblock(s);
        s.blocked = `blocked-${e.since ?? Date.now()}`;
        emit({
          type: "session.permission",
          sessionId: s.id,
          request: {
            id: s.blocked,
            name: "Claude Code",
            kind: "other",
            title: "Waiting in the bot's terminal",
            description: `Claude Code waits for an approval or an answer in the bot's terminal (herdr tab cc-${s.bot}); answer it there. Messages go once it is answered.`,
            actions: [{ id: "dismiss", label: "Dismiss", behavior: "deny", intent: "dismiss" }],
          },
        });
        return;
      case "permission":
        // The SDK runtime asks (canUseTool): Allow or Deny in the app, as for a pi bot's permission request.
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
        item({ type: "notification", id: `w-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`, level: "error", message: e.text });
        return;
      case "turn.end":
        if (!s.current) return;
        // Tool calls the turn left open (Claude Code gives an interrupted one no end): canceled with a stop, else failed.
        for (const [id, t] of s.tools)
          item({
            type: "tool_call",
            id: `c-${id}`,
            callId: id,
            name: t.name,
            detail: ccToolDetail({ name: t.name, input: t.input, done: true, isError: e.reason !== "stopped" }),
            ...(e.reason === "stopped" ? { status: "canceled", error: null } : { status: "failed", error: "The turn ended before this tool call did." }),
          } as never);
        s.tools.clear();
        if (e.reason === "refused") emit({ type: "session.turn", sessionId: s.id, turnId: s.current, state: "failed", error: { message: turnError("refusal", e.detail) } });
        else if (e.reason === "error")
          // As pi's process exit when Claude Code's session went; else an API error (retries exhausted, the context limit), with why.
          emit({ type: "session.turn", sessionId: s.id, turnId: s.current, state: "failed", error: { message: endError(e) } });
        // Only an interrupt is a cancel.
        else emit({ type: "session.turn", sessionId: s.id, turnId: s.current, state: e.reason === "stopped" ? "canceled" : "completed" });
        s.current = null;
        return;
    }
  }

  /**
   * A prompt the TUI submitted itself: Claude Code's notice that a background task ended is no message of the person's, a row for the task.
   * `sentAs`: the inbox item's id when it was one Paseo sent before this session (a daemon restart): its clientMessageId.
   */
  function submittedRow(s: Session, raw: string, engineOwn: boolean, id: string, sentAs?: string) {
    const text = plainPrompt(raw);
    const notice = parseTaskNotification(text) ?? (engineOwn ? { taskId: null, toolUseId: null, status: null, summary: text.slice(0, 300) || null, outputFile: null } : null);
    const it: TimelineItem = notice ? taskNotificationItem(notice, id) : { type: "user_message", id: `u-${id}`, text, ...(sentAs ? { clientMessageId: sentAs } : {}), revertToken: { turn: id } };
    emit({ type: "timeline.item", sessionId: s.id, item: it, timestamp: new Date().toISOString() });
  }

  /** A message answered inside a turn that was running, or logged with no turn of its own: its own turn ends with it. */
  function merged(s: Session, id: string, text: string) {
    unblock(s);
    s.stopping.delete(id);
    if (s.undelivered.delete(id)) {
      // Given up, then taken into the running turn after all: its notice goes; that turn's end clears the error.
      emit({ type: "session.notice", sessionId: s.id, notice: { id: `undelivered-${id}`, severity: "error", title: "Message not delivered", dismissed: true } });
      return;
    }
    // Folded into the running turn at a tool call's end: its row goes in here, where the model got it.
    taken(s, id);
    if (s.steered.delete(id)) return;
    // Sent before this session (kept in the inbox through a daemon restart): its row was never shown here.
    if (!s.waiting.includes(id)) return void submittedRow(s, text, false, id, id);
    s.waiting = s.waiting.filter((w) => w !== id);
    emit({ type: "session.turn", sessionId: s.id, turnId: id, state: "completed" });
  }

  /** The person's message is taken (or given up): its row, once, at this point of the chat. */
  function taken(s: Session, id: string) {
    const text = s.rows.get(id);
    if (text === undefined) return;
    s.rows.delete(id);
    emit({ type: "timeline.item", sessionId: s.id, item: { type: "user_message", id: `u-${id}`, text, clientMessageId: id, revertToken: { turn: id } }, timestamp: new Date().toISOString() });
  }

  /** A message the engine never took: its turn failed, with why. */
  function undelivered(s: Session, id: string, reason: string) {
    unblock(s);
    s.stopping.delete(id);
    s.undelivered.add(id);
    // Never taken: its row goes in now, with the notice of why (the message is not lost from the chat).
    taken(s, id);
    if (s.steered.delete(id)) {
      emit({ type: "session.notice", sessionId: s.id, notice: { id: `undelivered-${id}`, severity: "error", title: "Message not delivered", description: `${reason}.` } });
      return;
    }
    if (!s.waiting.includes(id)) return;
    s.waiting = s.waiting.filter((w) => w !== id);
    emit({ type: "session.turn", sessionId: s.id, turnId: id, state: "failed", error: { message: `Not delivered: ${reason}.` } });
    emit({ type: "session.notice", sessionId: s.id, notice: { id: `undelivered-${id}`, severity: "error", title: "Message not delivered", description: `${reason}.` } });
  }

  /**
   * Hands a message to the bot's engine (contract send). Its turn's start and its steps come as engine events; what
   * comes only as the send's answer: taken with no turn of its own (logged before, or merged as no turn ran), or never.
   */
  function deliver(s: Session, text: string, id: string) {
    const b = bridgeFor(s.bot, s.engine);
    b.session.send({ id, parts: [{ type: "text", text }] }).then(
      (a: EngineAccepted) => {
        const now = sessions.get(s.id);
        if (a.accepted === "before" && now) merged(now, id, "");
      },
      (error: unknown) => {
        const now = sessions.get(s.id);
        if (now && error instanceof EngineError && error.kind === "undelivered") undelivered(now, id, error.message);
        else if (now && !closed) warn(`cc ${s.bot}: ${(error as Error).message}`);
      },
    );
  }

  async function open(input: Extract<ProviderInput, { type: "session.open" }>) {
    // A throwaway session (Paseo's side agents: a workspace's title and branch name, a commit message) would be typed
    // into the bot's one Claude Code conversation: kept in its memory, and queued with the bot's own turns (a
    // scheduled run's). Refused, Paseo tries its next provider for it.
    if (input.config.persist === false) throw new Error("A Claude Code bot keeps one conversation: it takes no throwaway sessions (titles, branch names).");
    const { bot, profileDir } = resolveBot(input.config.cwd, deps.botsRoot, deps.optchatHome);
    const env = { ...process.env, ...input.config.env };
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
      rows: new Map(),
      stopping: new Set(),
      undelivered: new Set(),
      current: null,
      step: 0,
      tools: new Map(),
      blocked: null,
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
    // What this chat counted before (a reopened chat, a restarted daemon): the meter shows it until the next turn.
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
    // With idle-stop on, Claude Code starts with the first message (or now, for one left in the inbox), not when a
    // chat is opened: a phone opening its chats starts no engines.
    if (!deps.idle?.enabled || engine.queued > 0 || !engine.quiet()) void startTui(s);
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
      if (name === OPTCHAT_COMMAND.name) return void command(s, p.clientMessageId, name, args);
      if (name === "compact") {
        // As on a pi bot (pi-optchat cancels pi's compaction and says why): a note, no turn.
        emit({ type: "timeline.item", sessionId: s.id, item: { type: "notification", id: `n-${p.clientMessageId}`, level: "info", message: COMPACT_NOTE } as never });
        emit({ type: "session.prompt_result", sessionId: s.id, clientMessageId: p.clientMessageId, result: { type: "completed" } });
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
    // The same id again (a resend the daemon's receipts did not catch): no second row, turn or delivery. Its turn
    // runs on, or it was answered.
    const known = s.engine.known(turnId);
    if (known) {
      const result =
        known === "waiting" && s.waiting.includes(turnId)
          ? { type: "turn" as const, turnId, ...(s.rows.has(turnId) ? { row: "on-take" as const } : {}) }
          : { type: "completed" as const };
      emit({ type: "session.prompt_result", sessionId: s.id, clientMessageId: turnId, result });
      return;
    }
    if (p.delivery === "steer") {
      // Into the turn Paseo last saw start: the latest one sent, else the one the TUI runs. None: Paseo sends it as a turn.
      const active = s.waiting.at(-1) ?? s.current;
      if (!active) return fail("No turn is running to steer into.");
      own(s);
      s.rows.set(turnId, display);
      s.steered.add(turnId);
      deliver(s, text, turnId);
      emit({ type: "session.prompt_result", sessionId: s.id, clientMessageId: turnId, result: { type: "steer", turnId: active, row: "on-take" } });
      void startTui(s);
      return;
    }
    own(s);
    s.rows.set(turnId, display);
    s.waiting.push(turnId);
    deliver(s, text, turnId);
    emit({ type: "session.prompt_result", sessionId: s.id, clientMessageId: turnId, result: { type: "turn", turnId, row: "on-take" } });
    emit({ type: "session.turn", sessionId: s.id, turnId, state: "started" });
    void startTui(s);
  }

  async function dispatch(input: ProviderInput) {
    switch (input.type) {
      case "catalog": {
        // A bot's folder (the app asks per workspace) names its proxy; else the daemon's default source.
        const cwd = catalogCwd(input.cwd, deps);
        emit({ type: "catalog", requestId: input.requestId, catalog: { models: await models(cwd, process.env), modes: [], thinkingOptions: EFFORTS } });
        return;
      }
      case "session.configure": {
        const s = sessions.get(input.sessionId)!;
        const { model, thinkingOption } = input.changes;
        if (model !== undefined) s.model = model || undefined;
        if (thinkingOption !== undefined) s.effort = thinkingOption || undefined;
        emit(await configEvent(s));
        emit({ type: "request.completed", requestId: input.requestId });
        // The TUI's next step runs on them (the inbox mod's turn.step asks /run), as a pi bot's setModel: no restart.
        if (owner.get(s.bot) === s.id) s.engine.setRun({ model: s.model, effort: s.effort });
        return;
      }
      case "sessions":
        emit({ type: "sessions", requestId: input.requestId, sessions: listCcSessions(input, deps.botsRoot, deps.optchatHome, deps.host.engines.keys()) });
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
        // The app's chat search: the bot's whole log, read only (history-search.ts).
        try {
          const messages = await searchBotHistory({ ...input, botsRoot: deps.botsRoot, optchatHome: deps.optchatHome });
          emit({ type: "session.search", requestId: input.requestId, messages });
        } catch (error) {
          emit({ type: "request.failed", requestId: input.requestId, error: { message: (error as Error).message } });
        }
        return;
      case "session.revert": {
        // As pi: not while a turn runs (Paseo stops it first). The chat stops showing the message and what followed.
        const s = sessions.get(input.sessionId)!;
        try {
          if (input.scope !== "conversation") throw new Error("Claude Code bots rewind the conversation only.");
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
        // Dismissed in the app: the prompt itself is answered in the terminal.
        const s = sessions.get(input.sessionId);
        if (s && s.blocked === input.permissionId) unblock(s);
        // A tool call of the SDK runtime: the owner's answer goes to it (its permission-done clears the card).
        else if (s && s.asks.has(input.permissionId)) {
          const r = input.response;
          const answered = deps.launcher.answer?.(s.bot, input.permissionId, r.behavior === "allow" ? { behavior: "allow", ...(r.updatedInput ? { updatedInput: r.updatedInput } : {}) } : { behavior: "deny", ...(r.message ? { message: r.message } : {}) });
          if (!answered && s.asks.delete(input.permissionId)) emit({ type: "session.permission_resolved", sessionId: s.id, permissionId: input.permissionId });
        }
        return;
      }
      case "session.interrupt": {
        const s = sessions.get(input.sessionId);
        if (s) {
          // A running turn gets Esc. The owner's own messages still waiting are dropped. Bot DMs and room messages
          // still go, as for a bot on pi, where they were steered into the turn already: typed, they start the next
          // turn (typed text lifts Claude Code's hold after a Stop). The owner's message being typed cannot be taken
          // back: its turn gets Esc as soon as Claude Code takes it.
          const kept: string[] = [];
          for (const id of s.waiting) {
            const text = s.engine.itemText(id);
            if (text !== undefined && isBotTraffic(text)) kept.push(id);
            else if (bridgeFor(s.bot, s.engine).session.cancel(id) || text === undefined) {
              // Never taken: its row stays in the chat, with its turn canceled.
              taken(s, id);
              emit({ type: "session.turn", sessionId: s.id, turnId: id, state: "canceled" });
            }
            else {
              kept.push(id);
              s.stopping.add(id);
            }
          }
          s.waiting = kept;
          // Acknowledged once the stop is under way, at most STOP_ACK_MS: the turn's end comes as an event (the engine
          // session ends it even when Claude Code never does), and Paseo ends it on its side if that is late.
          if (s.current) {
            let timer: ReturnType<typeof setTimeout> | undefined;
            await Promise.race([stopTurn(s), new Promise<void>((r) => (timer = setTimeout(r, deps.stopAckMs ?? STOP_ACK_MS)))]);
            clearTimeout(timer);
          }
        }
        emit({ type: "request.completed", requestId: input.requestId });
        return;
      }
      case "session.close": {
        const s = sessions.get(input.sessionId);
        if (s) {
          sessions.delete(s.id);
          // The bot's other chat opened last shows its turns from now (a side agent's chat closed, the bot's own stays).
          if (owner.get(s.bot) === s.id) {
            const next = [...sessions.values()].filter((o) => o.bot === s.bot).at(-1);
            if (next) owner.set(s.bot, next.id);
            else owner.delete(s.bot);
          }
          // No chat of the bot left: nothing reads its engine's events here.
          if (![...sessions.values()].some((o) => o.bot === s.bot)) closeBridge(s.bot);
        }
        emit({ type: "session.closed", sessionId: input.sessionId });
        emit({ type: "request.completed", requestId: input.requestId });
        return;
      }
      default:
        if ("requestId" in input) emit({ type: "request.failed", requestId: input.requestId, error: { message: `Claude Code bots do not support ${input.type}.` } });
    }
  }

  return {
    version: 1,
    capabilities,
    async send(input) {
      if (closed) throw new Error("Provider connection is closed");
      if ("sessionId" in input && input.type !== "session.open" && !sessions.has(input.sessionId)) throw new Error(`Unknown session: ${input.sessionId}`);
      queueMicrotask(() => void dispatch(input).catch((error) => warn(`cc provider: ${(error as Error).message}`)));
    },
    onEvent(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    async close() {
      closed = true;
      for (const bot of [...bridges.keys()]) {
        deps.idle?.forget(bot);
        closeBridge(bot);
      }
      sessions.clear();
      listeners.clear();
    },
  };
}
