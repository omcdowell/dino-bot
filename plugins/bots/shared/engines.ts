/**
 * The engines a bot's chat can run on, in one table (design OE1 section 2.4; unit U6). Every place that asked "is this
 * chat pi or Claude Code?" by its provider id asks this table instead, so a new engine is one entry here.
 *
 * The setting is `chat.engine` in a bot's .bot.json: `{engine, model?, thinkingOptionId?}`. Paseo still names an
 * agent's provider (`optchat`, `optchat-cc/<model>`), so the setting turns into that string where a chat is made. A
 * .bot.json written before U6 has only `chat.provider`; it is still read, and a new write keeps a `provider` copy so a
 * rollback to the older plugin reads the bot as it was.
 *
 * No node import here: the app, the daemon and the CLIs all read it.
 */
import type { EngineCaps } from "./engine-caps";

/** The provider id Paseo knows OptChat on pi by (shared/rpc.ts OPTCHAT_PROVIDER is this). */
export const PI_PROVIDER = "optchat";
/** The provider id of bots on Claude Code (server/cc/provider.ts). */
export const CC_PROVIDER_ID = "optchat-cc";
/** The provider id of bots on Antigravity (server/agy/provider.ts). */
export const AGY_PROVIDER_ID = "optchat-agy";
/** The provider id of bots on OpenAI Codex (server/codex/provider.ts). */
export const CODEX_PROVIDER_ID = "optchat-codex";

const CC_COMMON = {
  context: "compact",
  turnContext: "messages",
  images: "path",
  cacheMarks: "proxy",
  complete: false,
  hostTools: "native",
  thinking: true,
  toolProgress: true,
  subagents: "result",
  configure: true,
} as const;

/**
 * Claude Code on the Claude Agent SDK (the default runtime). Checked by test/engine-contract.test.ts. `steer`
 * "into-turn": a message sent while a turn runs goes to Claude Code at once, which takes it into that turn at its next
 * tool call's end (command_lifecycle `started` before the turn's result); a turn with no tool call left answers first
 * and the message runs as the next turn. `survivesRestart` false: a daemon restart ends a running turn (its message is
 * logged unanswered); the conversation itself is resumed (sdk-runtime.ts).
 */
export const CC_SDK_CAPS: EngineCaps = {
  ...CC_COMMON,
  steer: "into-turn",
  systemPrompt: "session",
  ack: "id",
  permissions: "ask",
  survivesRestart: false,
  usage: { tokens: true, cost: true, rateLimits: true },
};

/**
 * Claude Code's TUI in herdr (kept for rollback). Checked by test/engine-contract.test.ts. `steer` "next-turn": the
 * engine types a message only while the TUI is idle.
 */
export const CC_TUI_CAPS: EngineCaps = {
  ...CC_COMMON,
  steer: "next-turn",
  systemPrompt: "turn",
  ack: "text",
  permissions: "own-ui",
  survivesRestart: true,
  usage: { tokens: true, cost: true, rateLimits: false },
};

/**
 * pi-optchat as Paseo's pi provider reports it. Checked by test/engine-contract.test.ts through test/pi-bench.ts (unit
 * U5): pi itself is not behind an EngineSession (OptChat runs inside pi's process; OE1 section 2.5), so the bench puts
 * the provider's session behind the contract with a test-only adapter.
 *
 * `complete: false`: OptChat's summaries run inside pi (its compactor on pi's model registry), so nothing outside pi
 * can ask pi for a one-shot completion; the design's `true` described pi's process, not what the daemon can reach.
 * `permissions: "none"`: pi asks no tool permissions. An extension's question (ask_user, confirm) reaches the app as a
 * Paseo card; the contract has no word for it yet (the bench reports it as a notice).
 */
export const PI_CAPS: EngineCaps = {
  context: "replace",
  turnContext: "messages",
  systemPrompt: "turn",
  ack: "id",
  steer: "into-turn",
  images: "block",
  cacheMarks: "host",
  complete: false,
  hostTools: "native",
  permissions: "none",
  survivesRestart: false,
  thinking: true,
  toolProgress: true,
  subagents: "result",
  usage: { tokens: true, cost: true, rateLimits: false },
  configure: true,
};

/**
 * An ACP agent (server/engine/acp/session.ts) under the contract: a new agent session per turn with the view first, the
 * memory's tools as an MCP server, permissions asked through the daemon. `complete`: the engine offers a one-shot
 * completion (Antigravity's `agy -p`) for the memory's summaries. `steer` "into-turn": the agent takes a second prompt
 * mid-turn (agy). Checked by test/acp-engine.test.ts.
 */
export function acpCaps(opts: { imageBlocks?: boolean; complete?: boolean; steer?: EngineCaps["steer"] } = {}): EngineCaps {
  return {
    context: "fresh-session",
    turnContext: "text",
    systemPrompt: "turn",
    ack: "id",
    steer: opts.steer ?? "next-turn",
    images: opts.imageBlocks ? "block" : "path",
    cacheMarks: "provider",
    complete: opts.complete === true,
    hostTools: "mcp",
    permissions: "ask",
    survivesRestart: false,
    thinking: true,
    toolProgress: true,
    subagents: "result",
    usage: { tokens: true, cost: false, rateLimits: false },
    configure: true,
  };
}

/**
 * Antigravity (`agy acp`): images as `[image: path]` lines, summaries through `agy -p`, a message mid-turn steers the
 * turn (a second session/prompt to the turn's session).
 */
export const AGY_CAPS: EngineCaps = acpCaps({ complete: true, steer: "into-turn" });

/**
 * OpenAI Codex (`codex app-server --stdio`): one persistent thread per bot (`thread/resume` across turns and restarts),
 * mid-turn steering (`turn/steer`), OptChat memory tools via MCP, summaries through `codex exec --ephemeral --json`,
 * live token usage and ChatGPT rate-limit windows.
 */
export const CODEX_CAPS: EngineCaps = {
  context: "compact",
  turnContext: "text",
  systemPrompt: "session",
  ack: "id",
  steer: "into-turn",
  images: "path",
  cacheMarks: "provider",
  complete: true,
  hostTools: "mcp",
  permissions: "ask",
  survivesRestart: false,
  thinking: true,
  toolProgress: true,
  subagents: "result",
  usage: { tokens: true, cost: false, rateLimits: true },
  configure: true,
};

/** A way to sign in to an engine, and whether a public DinoBot may offer it (OE1 section 4; inferred, not legal advice). */
export interface EngineLogin {
  kind: "plan" | "api-key";
  inPublicProduct: "allowed" | "needs-approval" | "forbidden";
  /** Only on this runtime (Claude Code's `sdk` or `tui`); absent: every runtime. */
  runtime?: string;
  /** The page that says so. */
  source: string;
}

export interface EngineEntry {
  /** The setting's value (`chat.engine`). */
  id: string;
  label: string;
  /** The Paseo provider id its chats run on; a chat's provider is this, or this/<model>. */
  provider: string;
  /** Whether a chat may name no model (the engine's own default). pi's chat needs one: no model is the host's pick. */
  bareProvider: boolean;
  /** The default runtime's capabilities. */
  caps: EngineCaps;
  /** Other runtimes' capabilities, by runtime name. */
  runtimes?: Record<string, EngineCaps>;
  logins: EngineLogin[];
  /** Who writes the bot's memory summaries on this engine (the app's summaries section reads it; shared/engine-menu.ts). */
  summaries: EngineSummaries;
}

/**
 * Where an engine's memory summaries run by default, and the words the app shows for it.
 * - `self`: the engine writes them itself, inside the chat (pi-optchat's own compactor); the app offers no runner.
 * - `in-session`: the bot's own engine session answers each summary job (Claude Code, on a Claude model).
 * - `engine`: the engine's own one-shot completion (caps.complete), outside any turn (Antigravity's `agy -p`).
 * Every runner but `self` can be swapped for the host's pi CLI (shared/compactor-runner.ts).
 */
export interface EngineSummaries {
  runner: "self" | "in-session" | "engine";
  /** In a few words, after "Summaries run in/on": "the bot's Claude Code session", "agy -p, your Google plan". */
  how: string;
  /**
   * `engine` runner only: the model and thinking level its summaries run on, whatever the chat's, when the account
   * offers it; else the chat's model at its lowest level. Absent: the chat's model.
   */
  model?: { id: string; level: string };
  /**
   * How a Claude compactor model runs on this engine while Claude Code is on the computer, in a few words: one Claude
   * Code call (the Claude Code bots' SDK and sign-in). Absent: Claude Code's own runner already is one.
   */
  claude?: string;
  /** What a Claude compactor runs on when Claude Code is not there or cannot run it: Antigravity's own Claude models, pi's sign-in. */
  claudeThen?: string;
}

/**
 * Antigravity bots' summaries (AS2): Gemini 4 Hydrogen, agy's cheapest and fastest Gemini 4, on low thinking (as
 * Sonnet is to Opus). A summary is one short line; Hydrogen kept the ids, names, decisions and asks Neon kept (10 Dec).
 */
export const AGY_SUMMARY_MODEL = { id: "gemini-4-hydrogen", level: "low" } as const;

/** Codex bots' summaries: a fast lightweight Codex model at low effort when listed, else the chat model's lowest effort. */
export const CODEX_SUMMARY_MODEL = { id: "gpt-6-luna", level: "low" } as const;

/** A Claude compactor's summaries on every engine but Claude Code's own (server/cc/claude-route.ts). */
export const CLAUDE_SUMMARIES = "Claude Code, your Claude sign-in";

export const ENGINES: readonly EngineEntry[] = [
  {
    id: "pi",
    label: "pi",
    provider: PI_PROVIDER,
    bareProvider: false,
    caps: PI_CAPS,
    summaries: { runner: "self", how: "pi-optchat's own compactor, inside the chat", claude: CLAUDE_SUMMARIES, claudeThen: "pi's own Anthropic sign-in" },
    logins: [
      { kind: "plan", inPublicProduct: "allowed", source: "https://developers.openai.com/codex/sign-in-with-chatgpt" },
      { kind: "api-key", inPublicProduct: "allowed", source: "the model provider's API terms" },
    ],
  },
  {
    id: "claude-code",
    label: "Claude Code",
    provider: CC_PROVIDER_ID,
    bareProvider: true,
    caps: CC_SDK_CAPS,
    runtimes: { sdk: CC_SDK_CAPS, tui: CC_TUI_CAPS },
    summaries: { runner: "in-session", how: "the bot's Claude Code session" },
    logins: [
      { kind: "plan", inPublicProduct: "allowed", runtime: "tui", source: "https://code.claude.com/docs/en/legal-and-compliance" },
      { kind: "plan", inPublicProduct: "needs-approval", runtime: "sdk", source: "https://code.claude.com/docs/en/agent-sdk/overview" },
      { kind: "api-key", inPublicProduct: "allowed", source: "https://code.claude.com/docs/en/agent-sdk/overview" },
    ],
  },
  {
    id: "antigravity",
    label: "Antigravity",
    provider: AGY_PROVIDER_ID,
    // agy's own default model when the chat names none.
    bareProvider: true,
    caps: AGY_CAPS,
    summaries: { runner: "engine", how: "agy -p, your Google plan", model: AGY_SUMMARY_MODEL, claude: CLAUDE_SUMMARIES, claudeThen: "agy -p, your Google plan" },
    logins: [
      // The owner's Google AI plan through the unmodified agy harness (Google's Dec 2026 terms allow `agy -p` and ACP).
      { kind: "plan", inPublicProduct: "needs-approval", source: "https://antigravity.google/docs/cli/headless" },
    ],
  },
  {
    id: "codex",
    label: "Codex",
    provider: CODEX_PROVIDER_ID,
    bareProvider: true,
    caps: CODEX_CAPS,
    summaries: { runner: "engine", how: "codex exec, your ChatGPT plan", model: CODEX_SUMMARY_MODEL, claude: CLAUDE_SUMMARIES },
    logins: [
      { kind: "plan", inPublicProduct: "allowed", source: "https://developers.openai.com/codex/sign-in-with-chatgpt" },
      { kind: "api-key", inPublicProduct: "allowed", source: "https://developers.openai.com/codex/cli" },
    ],
  },
];

export function engineById(id: string | null | undefined): EngineEntry | null {
  return ENGINES.find((e) => e.id === id) ?? null;
}

/** The engine a provider string runs on (`optchat-cc`, `optchat-cc/opus`, `optchat/openai-codex/gpt-6`), or null. */
export function engineOfProvider(provider: string | null | undefined): EngineEntry | null {
  if (typeof provider !== "string") return null;
  const head = provider.split("/")[0];
  return ENGINES.find((e) => e.provider === head) ?? null;
}

/** An OptChat agent's provider (Paseo reports the bare id: `optchat`, `optchat-cc`). */
export function isOptChatProvider(provider: string | null | undefined): boolean {
  return ENGINES.some((e) => e.provider === provider);
}

/** The model part of a provider string: `optchat/openai-codex/gpt-6` → `openai-codex/gpt-6`; none → "". */
export function providerModel(provider: string): string {
  const slash = provider.indexOf("/");
  return slash < 0 ? "" : provider.slice(slash + 1);
}

/** The Paseo provider string for an engine and model. */
export function chatProvider(engine: EngineEntry, model?: string | null): string {
  return model ? `${engine.provider}/${model}` : engine.provider;
}

/** A chat's run: the Paseo provider string and the effort. Same shape as server/bots.ts ChatConfig. */
export interface ChatRun {
  provider: string;
  thinkingOptionId?: string;
}

/** Whether a provider string names a known engine in a form it can run (pi needs a model). */
export function runnableProvider(provider: string): boolean {
  const engine = engineOfProvider(provider);
  return !!engine && (engine.bareProvider || providerModel(provider) !== "");
}

/**
 * A bot's `chat` setting from its .bot.json, as the run it names; null when it names none that can run. `engine` wins
 * over a legacy `provider` when both are there (a write since U6 keeps both).
 */
export function readChatSetting(chat: unknown): ChatRun | null {
  if (!chat || typeof chat !== "object") return null;
  const c = chat as { engine?: unknown; model?: unknown; provider?: unknown; thinkingOptionId?: unknown };
  const thinking = typeof c.thinkingOptionId === "string" && c.thinkingOptionId ? { thinkingOptionId: c.thinkingOptionId } : {};
  if (typeof c.engine === "string") {
    const engine = engineById(c.engine);
    if (!engine) return null;
    const provider = chatProvider(engine, typeof c.model === "string" ? c.model : null);
    return runnableProvider(provider) ? { provider, ...thinking } : null;
  }
  if (typeof c.provider === "string" && runnableProvider(c.provider)) return { provider: c.provider, ...thinking };
  return null;
}

/** The `chat` to write in a .bot.json for a run: the setting, and the legacy `provider` copy for a rollback. */
export function writeChatSetting(run: ChatRun): { engine: string; model?: string; thinkingOptionId?: string; provider: string } {
  const engine = engineOfProvider(run.provider);
  if (!engine) throw new Error(`no engine runs ${run.provider}`);
  const model = providerModel(run.provider);
  return {
    engine: engine.id,
    ...(model ? { model } : {}),
    ...(run.thinkingOptionId ? { thinkingOptionId: run.thinkingOptionId } : {}),
    provider: run.provider,
  };
}
