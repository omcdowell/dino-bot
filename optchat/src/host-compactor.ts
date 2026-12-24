/**
 * The host's compaction model, for a profile that names none: `models.compaction` in the bots plugin's settings file,
 * whose path the host gives in OPTCHAT_HOST_SETTINGS. Read when used, so a change there reaches every bot at its next
 * summary. This module imports nothing of pi's (it is part of pi-optchat/api: the plugin reads the setting with it too).
 */
import { readFileSync } from 'node:fs';

/** The bots plugin's settings file, in a pi chat's and an import's environment. */
export const HOST_SETTINGS_ENV = 'OPTCHAT_HOST_SETTINGS';

export interface HostCompactor {
  provider: string;
  model: string;
  thinking: 'off' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max';
}
const LEVELS = new Set(['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);

/** A settings pick as a compactor: Claude Code's models are `anthropic/claude-…` (its alias `sonnet`: the newest one). */
export function compactorOfPick(value: unknown): HostCompactor | null {
  if (typeof value !== 'object' || value === null) return null;
  const { provider, model, thinking } = value as Record<string, unknown>;
  if (typeof provider !== 'string' || !provider || typeof model !== 'string' || !model) return null;
  const level = (typeof thinking === 'string' && LEVELS.has(thinking) ? thinking : 'off') as HostCompactor['thinking'];
  if (provider !== 'claude-code') return { provider, model, thinking: level };
  return { provider: 'anthropic', model: model.startsWith('claude-') ? model : `claude-${model}`, thinking: level };
}

/** The host's compaction model in that settings file; null when it names none. Throws on a file that does not parse. */
export function hostCompactorAt(path: string): HostCompactor | null {
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch {
    return null;
  }
  const raw = JSON.parse(text) as { models?: { compaction?: unknown } | null } | null;
  return compactorOfPick(raw?.models?.compaction);
}

export const hostSettingsPath = (env: NodeJS.ProcessEnv = process.env) => env[HOST_SETTINGS_ENV]?.trim() || undefined;

export function hostCompactor(env: NodeJS.ProcessEnv = process.env): HostCompactor | null {
  const path = hostSettingsPath(env);
  return path ? hostCompactorAt(path) : null;
}
