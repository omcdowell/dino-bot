/**
 * One memory summary on Claude through Claude Code, for a bot whose chat does not run on Claude Code and whose profile
 * names a Claude compactor (CR1, CS1: Antigravity, Codex and pi bots; claude-route.ts is the route around it).
 *
 * Nothing new is signed in to or installed: it is the Claude Agent SDK the Claude Code bots already run on (sdk-load.ts,
 * the same pinned version, fetched the same way), the `claude` they run (findClaude), and their route: the bot's
 * `cc.baseUrl` proxy (ccProxyFor) when it has one, else Claude Code's own login. Never an API key from the daemon's env
 * (botEnv drops ANTHROPIC_*). One turn, no tools, no settings, MCP servers, slash commands or saved session.
 *
 * Caching: the prompt goes as content blocks, with Anthropic's cache mark on the block the caller marks (the end of the
 * view, before the task). Claude Code sends the mark on. As one string the view and the task were one block, whose only
 * mark came after the task, so every call wrote the whole view to the cache again and none read it. Claude Code sets
 * three marks of its own (4 is Anthropic's limit), so one of the caller's fits.
 *
 * It rejects with Claude Code's words.
 */
import { mkdirSync } from "node:fs";
import { delimiter, dirname, join } from "node:path";
import { botEnv, ccProxyFor, findClaude as findClaudeBin } from "./launch";
import { loadSdk } from "./sdk-load";
import type { ClaudeSdk, SdkEffort, SdkOptions, SdkBlocksMessage, SdkTextBlock } from "./sdk-types";

export interface ClaudeCompleteRequest {
  system: string;
  /** One text, or its blocks in order; `cache` marks the end of the part repeated calls share (one block at most). */
  prompt: string | ReadonlyArray<{ text: string; cache?: boolean }>;
  /** The model as Claude Code takes it: an exact id, or a family alias (claude-model.ts decides which). */
  model: string;
  /** The compactor's thinking level; Claude Code's effort. */
  effort?: string;
  /** An empty folder of the profile's: the call's working folder (and, through a proxy, its config folder's parent). */
  cwd: string;
  /** The bot's folder (its .bot.json `cc` names the proxy, as for its Claude Code). */
  botDir?: string;
  env: Record<string, string | undefined>;
  signal: AbortSignal;
  /** The model began to answer: what the call wrote to the cache can be read from now on. */
  onAnswer?: () => void;
}

/** One user message with the prompt's blocks. */
async function* userMessage(prompt: ReadonlyArray<{ text: string; cache?: boolean }>): AsyncGenerator<SdkBlocksMessage> {
  const content = prompt.map((b): SdkTextBlock => ({ type: "text", text: b.text, ...(b.cache ? { cache_control: { type: "ephemeral" } } : {}) }));
  yield { type: "user", message: { role: "user", content }, parent_tool_use_id: null };
}

/** usage: the SDK result's (Anthropic's names). costUsd: Claude Code's estimate (total_cost_usd). */
export interface ClaudeCompleteResult {
  text: string;
  usage?: { input_tokens?: number; output_tokens?: number; cache_read_input_tokens?: number; cache_creation_input_tokens?: number };
  costUsd?: number | null;
  model?: string;
}

export type ClaudeComplete = (req: ClaudeCompleteRequest) => Promise<ClaudeCompleteResult>;

const EFFORTS: readonly SdkEffort[] = ["low", "medium", "high", "xhigh", "max"];

/** The Claude Agent SDK result message, with the fields read. */
interface ResultMessage {
  type: "result";
  subtype?: string;
  is_error?: boolean;
  result?: unknown;
  errors?: unknown;
  total_cost_usd?: unknown;
  usage?: ClaudeCompleteResult["usage"];
  modelUsage?: Record<string, unknown>;
}

export function sdkClaudeComplete(
  deps: { sdk?: (env: NodeJS.ProcessEnv) => Promise<ClaudeSdk>; findClaude?: (env: NodeJS.ProcessEnv) => string | null } = {},
): ClaudeComplete {
  return async (req) => {
    const env = req.env as NodeJS.ProcessEnv;
    const claude = (deps.findClaude ?? findClaudeBin)(env);
    if (!claude) throw new Error("Claude Code is not installed on this computer (claude.com/download)");
    const sdk = await (deps.sdk ?? ((e) => loadSdk(e)))(env);
    mkdirSync(req.cwd, { recursive: true, mode: 0o700 });
    const proxy = ccProxyFor(req.botDir ?? "", req.env);
    // Through a proxy Claude Code needs no login: a config folder of its own, so a plan login is never preferred
    // (launch.ts ccRoute does the same for the bot's Claude Code).
    const configDir = proxy ? join(req.cwd, "claude-config") : req.env.DINOBOT_CLAUDE_CONFIG_DIR;
    if (configDir) mkdirSync(configDir, { recursive: true, mode: 0o700 });
    const base = { ...req.env, PATH: [dirname(claude), req.env.PATH ?? ""].filter(Boolean).join(delimiter) };
    const effort = req.effort === "minimal" ? "low" : EFFORTS.find((e) => e === req.effort);
    const abort = new AbortController();
    const stop = () => abort.abort();
    if (req.signal.aborted) throw new Error("aborted");
    req.signal.addEventListener("abort", stop, { once: true });
    // FORCE_PROMPT_CACHING_5M: Claude Code's own marks live 5 minutes like ours. On a plan login they may live an hour, which
    // costs more to write, and Anthropic refuses an hour's mark after a 5-minute one.
    const options: SdkOptions = {
      model: req.model,
      ...(effort ? { effort } : {}),
      systemPrompt: req.system,
      maxTurns: 1,
      tools: [],
      settingSources: [],
      strictMcpConfig: true,
      persistSession: false,
      extraArgs: { "disable-slash-commands": null },
      pathToClaudeCodeExecutable: claude,
      cwd: req.cwd,
      env: { ...botEnv(base, proxy), ...(configDir ? { CLAUDE_CONFIG_DIR: configDir } : {}), FORCE_PROMPT_CACHING_5M: "1" },
      abortController: abort,
    };
    let result: ResultMessage | null = null;
    try {
      const q = sdk.query({ prompt: typeof req.prompt === "string" ? req.prompt : userMessage(req.prompt), options });
      for await (const m of q) {
        const type = (m as { type?: unknown })?.type;
        if (type === "assistant") req.onAnswer?.();
        if (type === "result") result = m as unknown as ResultMessage;
      }
    } finally {
      req.signal.removeEventListener("abort", stop);
    }
    if (req.signal.aborted) throw new Error("aborted");
    if (!result) throw new Error("Claude Code gave no result");
    const text = typeof result.result === "string" ? result.result : "";
    if (result.is_error || (result.subtype && result.subtype !== "success")) {
      const errors = Array.isArray(result.errors) ? result.errors.filter((e) => typeof e === "string").join("; ") : "";
      throw new Error(text || errors || `Claude Code ended with ${result.subtype ?? "an error"}`);
    }
    const cost = typeof result.total_cost_usd === "number" && Number.isFinite(result.total_cost_usd) ? result.total_cost_usd : null;
    const model = Object.keys(result.modelUsage ?? {})[0];
    return { text, ...(result.usage ? { usage: result.usage } : {}), costUsd: cost, ...(model ? { model } : {}) };
  };
}
