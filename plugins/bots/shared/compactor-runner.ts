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
 *   pi sign-in, so any model pi has (a cheap ChatGPT or local one) can write the summaries. Never a Claude model (pi is
 *   no longer used for Anthropic, 22 Dec): those run on Claude Code (resolveRunner; server/cc/claude-route.ts).
 *
 * Per bot: OptChat profile `config.json` `compactorRunner`. Global default: bots settings `compactorRunner` (Claude
 * Code bots only). Absent: automatic; for an engine with its own completion that is pi when the profile names a
 * compactor of the bot's own (compactorChosen), else the engine.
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

/**
 * A profile config.json that names a compactor of the bot's own: one setup did not copy from the host. Setup and a new
 * bot from the app write the host's compaction model with `setup: true` (lib/bots.mjs, server/manage.ts), and a later
 * "Choose models" rewrites only those (server/onboarding.ts applyToBots).
 */
export function compactorChosen(raw: unknown): boolean {
  const r = raw && typeof raw === "object" ? (raw as { compactor?: { provider?: unknown; model?: unknown } | null; setup?: unknown }) : null;
  return !!r && r.setup !== true && typeof r.compactor?.provider === "string" && typeof r.compactor?.model === "string";
}

/** `anthropic`: a Claude compactor that would have gone to pi, run on Claude Code instead (CR1, CS1). */
export type RunnerWhy = "bot" | "model" | "host" | "default" | "anthropic";

/**
 * The runner in effect. `ownEngine`: the bot's engine has its own completion (caps.complete).
 * - Own engine: the bot's own setting (pi or engine); else pi when the bot's profile names a compactor of its own
 *   (`compactorChosen`: config.json `compactor` without setup's `setup: true` marker; the owner, 9 Dec: "continue using
 *   Sonnet for summaries across all bots"); else the engine (agy's Hydrogen-low: a fresh install, whose compactor is
 *   setup's copy of the host default or none). The host default does not apply.
 * - Otherwise (Claude Code): the bot's own setting; else pi when the model is not one Claude Code can run (it used to
 *   fall back to Haiku silently); else the host default; else in-session.
 * - Then (CR1): pi is never the runner of a Claude compactor (isClaudeCompactor): in-session on Claude Code, the
 *   engine's Claude routes on an engine with its own completion (why "anthropic"; Claude Code first, CS1).
 */
export function resolveRunner(input: {
  bot: CompactorRunner | null;
  compactor: { provider?: unknown; model?: unknown } | null | undefined;
  host: CompactorRunner | null;
  ownEngine?: boolean;
  /** The profile names a compactor of the bot's own (not setup's copy of the host default). */
  compactorChosen?: boolean;
}): { runner: CompactorRunner; why: RunnerWhy } {
  const r = resolvePlain(input);
  // The owner, 21-22 Dec: "pi is no longer used for Anthropic". A Claude compactor runs the way Anthropic already runs
  // for the bot: Claude Code in its own session; an engine with its own completion on its Claude routes (one Claude
  // Code call on the SDK the Claude Code bots run on, server/cc/claude-route.ts; for Antigravity then agy's own Claude).
  if (r.runner === "pi" && isClaudeCompactor(input.compactor)) return { runner: input.ownEngine === true ? "engine" : "in-session", why: "anthropic" };
  return r;
}

function resolvePlain(input: Parameters<typeof resolveRunner>[0]): { runner: CompactorRunner; why: RunnerWhy } {
  const own = input.ownEngine === true;
  const bot = botRunner(input.bot, own);
  if (bot) return { runner: bot, why: "bot" };
  if (own) return input.compactorChosen === true ? { runner: "pi", why: "model" } : { runner: "engine", why: "default" };
  if (!isClaudeCompactor(input.compactor)) return { runner: "pi", why: "model" };
  const host = botRunner(input.host, false);
  if (host) return { runner: host, why: "host" };
  return { runner: "in-session", why: "default" };
}
