/**
 * The Claude Code route for memory summaries (CS1): a Claude compactor of a bot whose chat does not run on Claude Code
 * runs as one Claude Code call (claude-complete.ts), on the exact model the profile names. One route for Codex and
 * Antigravity bots (their engines' first `claude` route, memory-host.ts runClaude) and pi bots (claude-helper.ts).
 *
 * - The model: the profile's; when this Claude Code does not know it, its family's alias for an hour. The newest Sonnet: the
 *   newest exact version, then the one before (claude-model.ts).
 * - The cache: summaries run in parallel, and a call cannot read what another has not written yet. So the first call on
 *   a view writes it and the others wait until the model answers (pi-optchat's primeFirst).
 * - A call that gives no answer in time fails, so that the summary goes on elsewhere.
 */
import { join } from "node:path";
import { primeFirst, type PromptBlock } from "pi-optchat/api";
import { sdkClaudeComplete, type ClaudeComplete } from "./claude-complete";
import { SummaryModel } from "./claude-model";
import { findClaude } from "./launch";
import type { SonnetSource } from "./latest-sonnet";
import type { OwnClaude } from "./memory-host";

/** Far over a summary's few seconds; with no way to the API Claude Code retries by itself for minutes. */
const CALL_MS = 90_000;

export interface ClaudeRouteOptions {
  /** The OptChat profile's folder: the calls run in its `claude-summaries`. */
  dir: string;
  /** The bot's folder (its .bot.json `cc` names a proxy, as for its Claude Code). */
  botDir?: string;
  env: () => NodeJS.ProcessEnv;
  /** Test seam: the call (then Claude Code counts as installed). */
  complete?: ClaudeComplete;
  /** Test seam: whether this computer has Claude Code (default: findClaude). */
  installed?: () => boolean;
  callMs?: number;
  /** Test seam: the newest Sonnets (default: the daemon's). */
  sonnets?: SonnetSource;
}

export function claudeCodeRoute(o: ClaudeRouteOptions): OwnClaude {
  const complete = o.complete ?? sdkClaudeComplete();
  const models = new SummaryModel(() => ({ dir: o.botDir, env: o.env() }), o.sonnets);
  const gate = primeFirst();
  const installed = o.installed ?? (() => !!o.complete || findClaude(o.env()) !== null);
  return {
    name: "Claude Code",
    missing: () => (installed() ? null : "Claude Code is not installed on this computer (claude.com/download)"),
    label: (c) => (installed() ? `${models.shown(c.model)} (Claude Code)` : undefined),
    run: async (c, system, prompt: PromptBlock[], signal) => {
      const marked = prompt.findIndex((b) => b.cache);
      const prefix = prompt.slice(0, marked + 1).map((b) => b.text).join("");
      const ask = async (model: string) => {
        const limit = o.callMs ?? CALL_MS;
        const call = new AbortController();
        const stop = () => call.abort();
        if (signal.aborted) stop();
        signal.addEventListener("abort", stop, { once: true });
        let late = false;
        const timer = setTimeout(() => ((late = true), stop()), limit);
        let warmed = (_ok: boolean) => {};
        try {
          if (marked >= 0) warmed = await gate(`${model}/${c.thinking}\n${system}\n${prefix}`, call.signal);
          return await complete({
            system,
            prompt,
            model,
            effort: c.thinking,
            cwd: join(o.dir, "claude-summaries"),
            ...(o.botDir ? { botDir: o.botDir } : {}),
            env: { ...o.env() },
            signal: call.signal,
            onAnswer: () => warmed(true),
          });
        } catch (error) {
          if (late && !signal.aborted) throw new Error(`no answer in ${Math.round(limit / 1000)} s`);
          throw error;
        } finally {
          warmed(false);
          clearTimeout(timer);
          signal.removeEventListener("abort", stop);
        }
      };
      const r = await models.run(c.model, ask);
      const u = r.usage ?? {};
      const n = (x: unknown) => (typeof x === "number" && Number.isFinite(x) && x > 0 ? x : 0);
      const tokens = { input_tokens: n(u.input_tokens), output_tokens: n(u.output_tokens), cache_read_input_tokens: n(u.cache_read_input_tokens), cache_creation_input_tokens: n(u.cache_creation_input_tokens) };
      return { text: r.text, tokens, model: r.model ?? models.exact(c.model), costUsd: r.costUsd ?? null, engine: "Claude Code" };
    },
  };
}
