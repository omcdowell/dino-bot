/**
 * Which model name a Claude summary asks Claude Code for: the exact version the profile names (`claude-sonnet-5-6`).
 * Claude Code's alias (`sonnet`) means whatever that Claude Code was built with (2.1.340: claude-sonnet-5-5, 2.1.354:
 * claude-sonnet-5-6), so it is only the fallback for a version Claude Code says it does not know. One for both routes:
 * the bot's own session (memory-host.ts, `$.model.complete`) and the one-shot SDK call (claude-complete.ts, for Codex).
 */

/** Claude Code's alias for a Claude model id's family, or null. */
export const claudeFamily = (model: string): string | null => /(opus|sonnet|haiku)/.exec(model)?.[1] ?? null;

/**
 * Claude Code's words for a model that does not exist or this account cannot use (measured on 2.1.340 and 2.1.354):
 * `$.model.complete` answers `api-error model_not_found` (404), the SDK "There's an issue with the selected model (…)".
 */
export const isUnknownModel = (error: string): boolean => /\bmodel_not_found\b|issue with the selected model/i.test(error);

/** How long an unknown version stays on the alias before it is asked for again (Claude Code updates itself). */
const RETRY_MS = 60 * 60_000;

export class ModelFallback {
  private readonly until = new Map<string, number>();
  /** What the last call that asked for a model ran on, by the model the profile names. */
  private readonly last = new Map<string, string>();
  constructor(private readonly now: () => number = Date.now) {}

  /** What to ask Claude Code for. */
  model(named: string): string {
    return (this.until.get(named) ?? 0) > this.now() ? (claudeFamily(named) ?? named) : named;
  }

  /** Claude Code does not know `named`: the alias to ask for instead, or null when there is none. */
  refused(named: string): string | null {
    const family = claudeFamily(named);
    if (!family || family === named) return null;
    this.until.set(named, this.now() + RETRY_MS);
    return family;
  }

  ran(named: string, model: string): void {
    this.last.set(named, model);
  }

  /** The model to show for `named`: the one that last ran, else (nothing ran yet) the one asked for. */
  shown(named: string): string {
    return this.last.get(named) ?? this.model(named);
  }
}
