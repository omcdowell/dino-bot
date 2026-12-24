/**
 * A Claude compactor of a pi chat runs on Claude Code, not on pi's Anthropic sign-in, when the host offers it.
 *
 * The host (DinoBot's bots plugin, server/cc/claude-helper.ts) runs the call: the same one its Codex and Antigravity
 * bots use. It listens on a Unix socket only its user can open and names it in OPTCHAT_CLAUDE_CODE. Without that
 * variable (plain pi), or while the host has no Claude Code, everything here steps aside: the summary runs in pi, and
 * its errors are pi's.
 *
 * Order: Claude Code; then pi's own Anthropic (a sign-in or API key); then the chat's own provider on its light model,
 * with one notice. A route that failed rests a while, so a limit does not cost a failed call per summary.
 */
import type { AssistantMessage } from '@earendil-works/pi-ai';
import type { ModelChoice } from './compactor.ts';
import type { Compressor } from './memory.ts';
import type { ClaudeCodeAnswer } from './claude-code-wire.ts';
import type { ClaudeCodeAsk } from './claude-code-host.ts';
import { MODEL_DEFAULTS, type Defaults } from './model-defaults.ts';
import { writeLine } from './write-line.ts';

const REST_MS = 5 * 60_000;

export const isClaude = (c: { provider: string; model: string }) => c.provider === 'anthropic' && c.model.startsWith('claude-');

/**
 * The light summary model of the provider the chat runs on: the defaults table's compaction model, else its import
 * model, when the table has one row for the provider (or a row for this very chat model) and pi has the model; else the
 * chat's own model without thinking. None for a chat on Anthropic: its sign-in is the one that just failed.
 */
export function lightModel(
  chat: { provider: string; id: string } | undefined,
  has: (provider: string, model: string) => boolean,
): ModelChoice | undefined {
  if (!chat || chat.provider === 'anthropic') return undefined;
  const rows = Object.values<Defaults>(MODEL_DEFAULTS).filter(r => r.provider === chat.provider);
  const row = rows.find(r => r.main.model === chat.id) ?? (rows.length === 1 ? rows[0] : undefined);
  const light = row?.compaction ?? row?.importCompaction;
  return light && has(light.provider, light.model) ? light : { provider: chat.provider, model: chat.id, thinking: 'off' };
}

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** The call as pi's usage ledger takes one. */
function asReply(model: string, answer: Extract<ClaudeCodeAnswer, { text: string }>): AssistantMessage {
  const t = answer.tokens ?? {};
  const [input, output, cacheRead, cacheWrite] = [
    t.input_tokens ?? 0,
    t.output_tokens ?? 0,
    t.cache_read_input_tokens ?? 0,
    t.cache_creation_input_tokens ?? 0,
  ];
  return {
    role: 'assistant',
    content: [{ type: 'text', text: answer.text }],
    api: 'anthropic-messages',
    provider: 'anthropic',
    model: answer.model ?? model,
    usage: {
      input,
      output,
      cacheRead,
      cacheWrite,
      totalTokens: input + output + cacheRead + cacheWrite,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: answer.costUsd ?? 0 },
    },
    stopReason: 'stop',
    timestamp: Date.now(),
  };
}

export interface ClaudeFirstOptions {
  /** The host's Claude Code (hostClaudeCode); undefined: every summary runs on `pi`. */
  ask: ClaudeCodeAsk | undefined;
  cwd: string;
  choice: () => ModelChoice;
  system: () => string;
  accepted: () => number;
  /** The compactor inside pi, on `choice`. */
  pi: Compressor;
  /** The chat's own provider's light model now (lightModel), and a compactor inside pi on the model it is given. */
  light: () => ModelChoice | undefined;
  piOn: (choice: () => ModelChoice) => Compressor;
  onUsage: (reply: AssistantMessage) => void;
  notice: (text: string) => void;
  restMs?: number;
}

export function claudeFirst(o: ClaudeFirstOptions): Compressor {
  const rest = o.restMs ?? REST_MS;
  // Per route: rests until, and why.
  const code = { until: 0, error: '', missing: false };
  const own = { until: 0, error: undefined as unknown };
  let told = false;
  let lightChoice: ModelChoice | undefined;
  const light = o.piOn(() => lightChoice!);
  return async (input, signal) => {
    const c = o.choice();
    if (!o.ask || !isClaude(c)) return o.pi(input, signal);
    if (Date.now() >= code.until) {
      try {
        const line = await writeLine(input, o.accepted(), async prompt => {
          const answer = await o.ask!({ cwd: o.cwd, model: c.model, thinking: c.thinking, system: o.system(), prompt }, signal);
          if ('error' in answer) throw Object.assign(new Error(answer.error), { missing: answer.missing === true });
          o.onUsage(asReply(c.model, answer));
          return answer.text;
        });
        told = false;
        return line;
      } catch (error) {
        if (signal.aborted) throw error;
        Object.assign(code, {
          until: Date.now() + rest,
          error: message(error),
          missing: (error as { missing?: boolean }).missing === true,
        });
      }
    }
    // No Claude Code here: pi's own way, its errors and retries included.
    if (code.missing) return o.pi(input, signal);
    if (Date.now() >= own.until) {
      try {
        const line = await o.pi(input, signal);
        told = false;
        return line;
      } catch (error) {
        if (signal.aborted) throw error;
        own.error = error;
        if (!o.light()) throw error;
        own.until = Date.now() + rest;
      }
    }
    lightChoice = o.light();
    if (!lightChoice) {
      own.until = 0;
      throw own.error;
    }
    if (!told) {
      told = true;
      o.notice(
        `Summaries on ${c.model} could not run (Claude Code: ${code.error.slice(0, 200)}; pi: ${message(own.error).slice(0, 200)}). They run on ${lightChoice.provider}/${lightChoice.model} until it can.`,
      );
    }
    return light(input, signal);
  };
}
