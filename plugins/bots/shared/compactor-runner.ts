/**
 * Where a bot's memory summaries run (FF1; AS1 for engines with their own completion). One summary tree and job queue
 * (server/cc/memory-host.ts); only the runner changes:
 *
 * - `in-session`: Claude Code bots. The bot's own Claude Code TUI answers the job with `$.model.complete` (the inbox
 *   mod), on a Claude family alias. Settings value `"in-session"` (aliases `"cc"`, `"claude-code"`).
 * - `engine`: bots whose engine has its own one-shot completion (engine contract `caps.complete`, today Antigravity's
 *   `agy -p`). The summary runs on the engine's own login and its summary model (shared/engines.ts), outside any
 *   turn. Only valid for such engines: a Claude Code bot's `"engine"` is ignored (and refused when set from the app).
 * - `pi`: the host's pi CLI answers it (server/cc/pi-runner.ts) with the profile's compactor model verbatim, on the host's
 *   pi sign-in, so any model pi has (a cheap ChatGPT or local one) can write the summaries.
 *
 * Per bot: OptChat profile `config.json` `compactorRunner`. Global default: bots settings `compactorRunner` (Claude
 * Code bots only; an engine with its own completion uses it unless the bot itself says pi). Absent: automatic.
 */
export type CompactorRunner = "in-session" | "pi" | "engine";
export const COMPACTOR_RUNNERS = ["in-session", "pi", "engine"] as const;

/** A settings value as a runner; null (automatic) for anything else. */
export function parseRunner(value: unknown): CompactorRunner | null {
  if (value === "pi") return "pi";
  if (value === "engine") return "engine";
  if (value === "in-session" || value === "cc" || value === "claude-code") return "in-session";
  return null;
}

/** The host default (bots settings): Claude Code bots' choices only, so `"engine"` is not one. */
export function parseHostRunner(value: unknown): Exclude<CompactorRunner, "engine"> | null {
  const r = parseRunner(value);
  return r === "engine" ? null : r;
}

/** A compactor Claude Code itself can run: pi's `anthropic` provider with a `claude-…` model. */
export function isClaudeCompactor(c: { provider?: unknown; model?: unknown } | null | undefined): boolean {
  return c?.provider === "anthropic" && typeof c.model === "string" && /^claude-/.test(c.model);
}

/** The runners a bot may name: its own engine and pi when the engine can complete by itself, else Claude Code's two. */
export function botRunners(ownEngine: boolean): readonly CompactorRunner[] {
  return ownEngine ? ["engine", "pi"] : ["in-session", "pi"];
}

/**
 * A bot's own setting as its engine reads it: `"engine"` on an engine without its own completion is no setting (null);
 * `"in-session"` on an engine with one means that engine (what it meant before AS1).
 */
export function botRunner(value: CompactorRunner | null, ownEngine: boolean): CompactorRunner | null {
  if (!value) return null;
  if (ownEngine) return value === "pi" ? "pi" : "engine";
  return value === "engine" ? null : value;
}

/**
 * The choices the app offers for a bot on this engine ("auto" first), from the engine table's `summaries.runner`; null
 * when the engine writes its own summaries (pi) or is unknown. Lives here, not in shared/engines.ts, so the engine table
 * keeps only type imports (it loads under Node's type stripping in the CLIs).
 */
export function summaryRunners(
  engine: { summaries: { runner: "self" | "in-session" | "engine" } } | null,
): Array<"auto" | CompactorRunner> | null {
  if (!engine || engine.summaries.runner === "self") return null;
  return ["auto", ...botRunners(engine.summaries.runner === "engine")];
}

export type RunnerWhy = "bot" | "model" | "host" | "default";

/**
 * The runner in effect. `ownEngine`: the bot's engine has its own completion (caps.complete).
 * - Own engine: the bot's own setting (pi or engine); else the engine. The host default does not apply.
 * - Otherwise (Claude Code): the bot's own setting; else pi when the model is not one Claude Code can run (it used to
 *   fall back to Haiku silently); else the host default; else in-session.
 */
export function resolveRunner(input: {
  bot: CompactorRunner | null;
  compactor: { provider?: unknown; model?: unknown } | null | undefined;
  host: CompactorRunner | null;
  ownEngine?: boolean;
}): { runner: CompactorRunner; why: RunnerWhy } {
  const own = input.ownEngine === true;
  const bot = botRunner(input.bot, own);
  if (bot) return { runner: bot, why: "bot" };
  if (own) return { runner: "engine", why: "default" };
  if (!isClaudeCompactor(input.compactor)) return { runner: "pi", why: "model" };
  const host = botRunner(input.host, false);
  if (host) return { runner: host, why: "host" };
  return { runner: "in-session", why: "default" };
}
