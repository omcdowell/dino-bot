/**
 * One memory summary on Claude through Claude Code, for a bot whose engine has no Claude of its own (Codex) and whose
 * profile names a Claude compactor (CR1: pi is no longer used for Anthropic, the owner 21-22 Dec; "continue using
 * Sonnet for summaries across all bots", 10 Dec).
 *
 * Nothing new is signed in to or installed: it is the Claude Agent SDK the Claude Code bots already run on (sdk-load.ts,
 * the same pinned version, fetched the same way), the `claude` they run (findClaude), and their route: the bot's
 * `cc.baseUrl` proxy (ccProxyFor) when it has one, else Claude Code's own login. Never an API key from the daemon's env
 * (botEnv drops ANTHROPIC_*). One turn, no tools, no settings, MCP servers, slash commands or saved session.
 *
 * It rejects with Claude Code's words; the memory host then runs the summary on the engine's own model and says so once.
 */
import { mkdirSync } from "node:fs";
import { delimiter, dirname, join } from "node:path";
import { botEnv, ccProxyFor, findClaude as findClaudeBin } from "./launch";
import { loadSdk } from "./sdk-load";
import type { ClaudeSdk, SdkEffort, SdkOptions } from "./sdk-types";

export interface ClaudeCompleteRequest {
  system: string;
  prompt: string;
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
      env: { ...botEnv(base, proxy), ...(configDir ? { CLAUDE_CONFIG_DIR: configDir } : {}) },
      abortController: abort,
    };
    let result: ResultMessage | null = null;
    try {
      const q = sdk.query({ prompt: req.prompt, options });
      for await (const m of q) if ((m as { type?: unknown })?.type === "result") result = m as ResultMessage;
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
