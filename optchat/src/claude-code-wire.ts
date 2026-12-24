/** What pi-optchat asks the host's Claude Code, and its answer (claude-code.ts; the host's end is server/cc/claude-helper.ts). */
import type { PromptBlock } from './write-line.ts';

/** The host's Unix socket, in a pi chat's environment. */
export const CLAUDE_CODE_ENV = 'OPTCHAT_CLAUDE_CODE';

export interface ClaudeCodeRequest {
  /** The chat's folder: the host finds the bot, and so its Claude Code route, by it. */
  cwd: string;
  model: string;
  thinking: string;
  system: string;
  prompt: PromptBlock[];
}
export interface ClaudeCodeTokens {
  input_tokens?: number;
  output_tokens?: number;
  cache_read_input_tokens?: number;
  cache_creation_input_tokens?: number;
}
/** missing: the host has no Claude Code (or knows no such bot): nothing was tried. */
export type ClaudeCodeAnswer =
  { text: string; model?: string; tokens?: ClaudeCodeTokens; costUsd?: number | null } | { error: string; missing?: boolean };
