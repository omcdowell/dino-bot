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

const CC_COMMON = {
  context: "compact",
  steer: "next-turn",
  images: "path",
  cacheMarks: "proxy",
  complete: false,
  hostTools: "native",
  thinking: true,
  toolProgress: true,
  subagents: "result",
  configure: true,
} as const;

/** Claude Code on the Claude Agent SDK (the default runtime). Checked by test/engine-contract.test.ts. */
export const CC_SDK_CAPS: EngineCaps = {
  ...CC_COMMON,
  systemPrompt: "session",
  ack: "id",
  permissions: "ask",
  survivesRestart: false,
  usage: { tokens: true, cost: true, rateLimits: true },
};

/** Claude Code's TUI in herdr (kept for rollback). Checked by test/engine-contract.test.ts. */
export const CC_TUI_CAPS: EngineCaps = {
  ...CC_COMMON,
  systemPrompt: "turn",
  ack: "text",
  permissions: "own-ui",
  survivesRestart: true,
  usage: { tokens: true, cost: true, rateLimits: false },
};

/**
 * pi-optchat, as the design states it (OE1 section 2.5). Not yet run through the conformance suite: pi is not behind
 * an EngineSession (unit U5).
 */
export const PI_CAPS: EngineCaps = {
  context: "replace",
  systemPrompt: "turn",
  ack: "id",
  steer: "into-turn",
  images: "block",
  cacheMarks: "host",
  complete: true,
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
 * completion (Antigravity's `agy -p`) for the memory's summaries. Checked by test/acp-engine.test.ts.
 */
export function acpCaps(opts: { imageBlocks?: boolean; complete?: boolean } = {}): EngineCaps {
  return {
    context: "fresh-session",
    systemPrompt: "turn",
    ack: "id",
    steer: "next-turn",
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

/** Antigravity (`agy acp`): images as `[image: path]` lines, summaries through `agy -p`. */
export const AGY_CAPS: EngineCaps = acpCaps({ complete: true });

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
}

export const ENGINES: readonly EngineEntry[] = [
  {
    id: "pi",
    label: "pi",
    provider: PI_PROVIDER,
    bareProvider: false,
    caps: PI_CAPS,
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
    logins: [
      // The owner's Google AI plan through the unmodified agy harness (Google's Dec 2026 terms allow `agy -p` and ACP).
      { kind: "plan", inPublicProduct: "needs-approval", source: "https://antigravity.google/docs/cli/headless" },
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
