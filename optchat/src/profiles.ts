import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, statSync, unlinkSync } from 'node:fs';
import { createConnection, createServer } from 'node:net';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import type { ModelChoice } from './compactor.ts';
import { record } from './cache.ts';
import { DEFAULT_SETTINGS, readSettings, type Settings } from './settings.ts';
import { hostCompactor, hostSettingsPath } from './host-compactor.ts';
import { MODEL_DEFAULTS, type Subscription } from './model-defaults.ts';
import { NEWEST_SONNET } from './newest-sonnet.ts';
import { atomicWrite } from './memory.ts';

export { atomicWrite };

export const dataHome = () => resolve(process.env.OPTCHAT_HOME ?? join(homedir(), '.optchat'));
const HOST = Symbol('host compactor');
/** Keys this fork doesn't use (upstream's `subagent`, `subagentLevels`, `maxAgents`) are kept as-is, so upstream pi-optchat can still open the profile. */
export interface ProfileConfig extends Settings {
  compactor: ModelChoice;
  /** The host's compactor when config.json names none (loadConfig); a symbol, so it is never written. */
  [HOST]?: ModelChoice;
  [key: string]: unknown;
}
export const defaults: ProfileConfig = {
  compactor: { provider: 'anthropic', model: NEWEST_SONNET, thinking: 'medium' },
  // Unused here; upstream requires it in config.json.
  subagent: { provider: 'anthropic', model: 'claude-opus-5-6', thinking: 'high' },
  ...DEFAULT_SETTINGS,
};
export const THINKING = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const;
export function profilePath(name: string) {
  if (!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(name)) throw new Error('Profile names: 1–64 lowercase letters, digits, hyphens, or underscores.');
  return join(dataHome(), 'profiles', name);
}
/** A folder can name its profile in this file, so a launcher that only sets the working directory (such as Paseo) needs no flag. */
export const PROFILE_FILE = '.optchat-profile';
/** The profile a session asks for without a picker: `--optchat-profile`, then `OPTCHAT_PROFILE`, then `<cwd>/.optchat-profile`. */
export function requestedProfile(flag: unknown, cwd: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  if (typeof flag === 'string' && flag.trim()) return flag.trim();
  const fromEnv = env.OPTCHAT_PROFILE?.trim();
  if (fromEnv) return fromEnv;
  let fromFolder: string;
  try {
    fromFolder = readFileSync(join(cwd, PROFILE_FILE), 'utf8').trim();
  } catch {
    return undefined;
  }
  if (!fromFolder) return undefined;
  profilePath(fromFolder); // validates the name
  return fromFolder;
}
export function listProfiles() {
  const root = join(dataHome(), 'profiles');
  return existsSync(root)
    ? readdirSync(root, { withFileTypes: true })
        .filter(f => f.isDirectory() && /^[a-z0-9][a-z0-9_-]{0,63}$/.test(f.name))
        .map(f => f.name)
        .sort()
    : [];
}
export function createProfile(name: string) {
  const dir = profilePath(name);
  if (existsSync(dir)) throw new Error(`Profile already exists: ${name}`);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  saveConfig(dir, defaults);
  atomicWrite(join(dir, 'AGENTS.md'), `# ${name}\n\nThis is the ${name} profile.\nAdd your personal instructions here.\n`);
}
/** Whether the profile names no compactor of its own, so that `compactor` is the host's. */
export function followsHost(config: ProfileConfig) {
  const host = config[HOST],
    own = config.compactor;
  return !!host && host.provider === own.provider && host.model === own.model && host.thinking === own.thinking;
}
/** A profile that follows the host stays so: its compactor is written only when another one was picked. */
export function saveConfig(dir: string, config: ProfileConfig) {
  const saved = followsHost(config) ? { ...config, compactor: undefined } : config;
  atomicWrite(join(dir, 'config.json'), JSON.stringify(saved, null, 2) + '\n');
}
function modelChoice(value: unknown): value is ModelChoice {
  return (
    record(value) &&
    typeof value.provider === 'string' &&
    typeof value.model === 'string' &&
    THINKING.some(level => level === value.thinking)
  );
}
/** Shown when a bot is opened before its models were chosen (a new bot's setup writes config.json then). */
export const NO_MODELS_YET =
  'This bot has no models chosen yet. Finish "Choose models" in the app (or run setup again on the computer), then send your message again.';
/** The compactor of a profile that names none: the host's setting, else its sign-in's in the defaults table, else Sonnet. */
function unsetCompactor(subscription: unknown): ModelChoice {
  const row = typeof subscription === 'string' && Object.hasOwn(MODEL_DEFAULTS, subscription) ? (subscription as Subscription) : undefined;
  const signIn = (row ? MODEL_DEFAULTS[row] : {}) as { compaction?: ModelChoice };
  return hostCompactor() ?? { ...(signIn.compaction ?? defaults.compactor) };
}
export function loadConfig(dir: string): ProfileConfig {
  if (!existsSync(join(dir, 'config.json'))) throw new Error(NO_MODELS_YET);
  const value: unknown = JSON.parse(readFileSync(join(dir, 'config.json'), 'utf8'));
  if (!record(value) || (value.compactor !== undefined && !modelChoice(value.compactor)))
    throw new Error(`Invalid profile config: ${dir}/config.json`);
  try {
    if (value.compactor !== undefined) return { ...value, compactor: value.compactor as ModelChoice, ...readSettings(value) };
    const host = unsetCompactor(value.subscription);
    return { ...value, compactor: host, [HOST]: host, ...readSettings(value) };
  } catch (error) {
    throw new Error(`Invalid profile config: ${dir}/config.json: ${error instanceof Error ? error.message : String(error)}`);
  }
}
/**
 * The compactor as config.json has it now. Another writer (the Paseo bots plugin's "Compaction
 * model" setting) may change the file while the profile is open, so each summary re-reads it when
 * its mtime or size moved, and copies the new choice into `config` (the settings page shows it).
 * So does the host's settings file, which a profile without a compactor follows.
 * A file that is missing or invalid keeps the last good choice.
 */
export function liveCompactor(dir: string, config: ProfileConfig): () => ModelChoice {
  const path = join(dir, 'config.json');
  const of = (file: string | undefined) => {
    if (!file) return undefined;
    try {
      const info = statSync(file);
      return `${info.mtimeMs}:${info.size}`;
    } catch {
      return undefined;
    }
  };
  const stamp = () => {
    const own = of(path);
    return own && `${own} ${of(hostSettingsPath()) ?? ''}`;
  };
  let seen = stamp();
  return () => {
    const now = stamp();
    if (now !== undefined && now !== seen) {
      seen = now;
      try {
        const read = loadConfig(dir);
        config.compactor = read.compactor;
        config[HOST] = read[HOST];
      } catch {
        // keep the last good compactor
      }
    }
    return config.compactor;
  };
}
export function instructions(dir: string) {
  return readFileSync(join(dir, 'AGENTS.md'), 'utf8');
}
export function lastProfile() {
  try {
    const name = readFileSync(join(dataHome(), 'last-profile'), 'utf8').trim();
    return listProfiles().includes(name) ? name : undefined;
  } catch {
    return undefined;
  }
}
export function rememberProfile(name: string) {
  atomicWrite(join(dataHome(), 'last-profile'), name);
}

export { checkSocketPath, lockProfile, ProfileBusyError, profileSocket, SOCKET_PATH_LIMIT } from './lock.ts';
