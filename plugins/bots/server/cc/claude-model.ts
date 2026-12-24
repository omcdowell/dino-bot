/**
 * Which model name a Claude summary asks Claude Code for: the exact version the profile names (`claude-sonnet-5-6`).
 * Claude Code's alias (`sonnet`) means whatever that Claude Code was built with (2.1.340: claude-sonnet-5-5, 2.1.354:
 * claude-sonnet-5-6), so it is only the fallback for a version Claude Code says it does not know. One for both routes:
 * the bot's own session (memory-host.ts, `$.model.complete`) and the one-shot SDK call (claude-complete.ts, for Codex).
 *
 * The newest Sonnet, `claude-sonnet` in a profile or the host's setting, is the newest exact version this computer knows
 * of (latest-sonnet.ts); refused, the version before it; the alias last (SummaryModel).
 */
import { isModelRefusal, NEWEST_SONNET, newestFirst } from "pi-optchat/api";
import { latestSonnet, type SonnetSource } from "./latest-sonnet";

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

/** What a bot's Claude summaries run on: one per bot and route, as it remembers what was refused and what ran. */
export class SummaryModel {
  private readonly fallback = new ModelFallback();
  private readonly newest = newestFirst();
  private ran: string | null = null;
  constructor(
    private readonly bot: () => { dir: string | undefined; env: Record<string, string | undefined> },
    private readonly sonnets: SonnetSource = latestSonnet,
  ) {}

  /** Asks for `named`, and for what stands in for it when Claude Code refuses it. `ask` rejects with Claude Code's words. */
  async run<T extends { model?: string }>(named: string, ask: (model: string) => Promise<T>): Promise<T> {
    const words = (error: unknown) => String((error as Error)?.message ?? error);
    if (named === NEWEST_SONNET) {
      const { dir, env } = this.bot();
      const r = await this.newest(await this.sonnets.candidates(dir, env), ask).catch((error) => {
        if (!isModelRefusal(words(error))) throw error;
        return ask("sonnet");
      });
      if (r.model) this.ran = r.model;
      return r;
    }
    const r = await ask(this.fallback.model(named)).catch((error) => {
      const alias = isUnknownModel(words(error)) ? this.fallback.refused(named) : null;
      if (!alias) throw error;
      return ask(alias);
    });
    if (r.model) this.fallback.ran(named, r.model);
    return r;
  }

  /** The model to show for `named`: the one that last ran, else the one that would be asked for. */
  shown(named: string): string {
    if (named !== NEWEST_SONNET) return this.fallback.shown(named);
    return this.ran ?? this.exact(named);
  }

  /** `named` as an exact id where it is the newest Sonnet (a price needs one). */
  exact(named: string): string {
    const { dir, env } = this.bot();
    return named === NEWEST_SONNET ? this.sonnets.shown(dir, env) : named;
  }
}
