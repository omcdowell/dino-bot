/**
 * Background import, for onboarding: the bot is already chatting while its old history is summarised.
 *
 * Everything is staged in `<profile>/imports/background/`, a directory shaped like a profile of its own, so the live
 * profile never sees a pending import (which would pause the bot). The runner:
 * - start: stages the imported entries plus the live log as it is now (rebuild mode: one chronological log);
 * - run: builds the summary tree with the import compactor; resumable (finished nodes are files), pausable (abort),
 *   and it stops cleanly at the first answer that means a rate limit, no credits or no such model, recording
 *   when to try again. For a bot, its host runs it again then (plugins/bots/server/import-owner.ts); by hand it is
 *   `cli.ts run`;
 * - finish: called by the process that holds the profile lock with its memory closed (the bot between turns):
 *   copies messages the bot logged since start onto the end of the new log, moves the generation into the profile
 *   and swaps active-memory.json. The old generation stays on disk.
 */
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, linkSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync, readdirSync } from 'node:fs';
import { join, relative } from 'node:path';
import { record } from '../cache.ts';
import { atomicWrite, records, isEntry, type Compressor, type Entry } from '../memory.ts';
import { classify, failureOf, modelMissing, OUT_OF_CREDITS, type FailureClass } from '../provider-error.ts';
import {
  importReady,
  memoryDirectory,
  pendingImport,
  prepareImport,
  runImport,
  discardImport,
  type ImportJob,
  type ImportProgress,
  type ImportedEntry,
} from './job.ts';

export const backgroundDir = (dir: string) => join(dir, 'imports', 'background');
const stateFile = (dir: string) => join(backgroundDir(dir), 'state.json');
/** How long to wait after a rate limit that gave no Retry-After. Subscription windows reset in hours, not seconds. */
export const DEFAULT_PAUSE_MS = 30 * 60_000;
const MAX_PAUSE_MS = 6 * 3_600_000;
/** Only the user can add credits or choose another model, whenever that is: the owner asks after 15, 30, then every 60 minutes. */
const SETUP_PAUSE_MS = 15 * 60_000;
const MAX_SETUP_PAUSE_MS = 3_600_000;

export interface BackgroundState {
  id: string;
  /** The live generation at start, relative to the profile, and how many of its messages the staged log holds. */
  live: string;
  base: number;
  started: string;
  /** `running` with no live runner (the computer went down): its owner starts one. `paused`: only the user goes on. */
  status: 'running' | 'paused' | 'rate-limited' | 'out-of-credits' | 'no-model' | 'ready' | 'failed';
  resumeAfter?: string;
  /** Out of credits, no such model: when its owner asks again. A run by hand need not wait for it. */
  retryAt?: string;
  /** Runs in a row that a limit ended before they built anything: the waits grow with it. */
  tries?: number;
  /** Why it stopped. Out of credits, no such model: a sentence for the user; otherwise the provider's words. */
  reason?: string;
  progress?: ImportProgress;
}
export function backgroundState(dir: string): BackgroundState | undefined {
  if (!existsSync(stateFile(dir))) return undefined;
  const value: unknown = JSON.parse(readFileSync(stateFile(dir), 'utf8'));
  if (!record(value) || typeof value.id !== 'string' || typeof value.live !== 'string' || !Number.isSafeInteger(value.base))
    throw new Error('Invalid background import state.');
  return value as unknown as BackgroundState;
}
const save = (dir: string, state: BackgroundState) => atomicWrite(stateFile(dir), JSON.stringify(state, null, 2) + '\n');

/** The live log, read only: the bot may hold the profile, so no Memory is opened on it. */
function liveLog(dir: string): { directory: string; root: Entry[] } {
  const directory = memoryDirectory(dir);
  const log = existsSync(join(directory, 'main')) ? records(join(directory, 'main'), () => {}) : [];
  if (!log.every(isEntry)) throw new Error('Invalid OptChat log; refusing to import.');
  return { directory, root: (log as Entry[]).sort((a, b) => a.i - b.i) };
}

/** Stages a background import: paused, or (`go`) for its owner to run. Returns undefined when every entry is already in memory. */
export function startBackground(
  dir: string,
  entries: readonly ImportedEntry[],
  { go = false }: { go?: boolean } = {},
): BackgroundState | undefined {
  if (backgroundState(dir)) throw new Error('A background import already exists; resume, finish or discard it.');
  const live = liveLog(dir),
    bg = backgroundDir(dir);
  mkdirSync(bg, { recursive: true, mode: 0o700 });
  const job = prepareImport(bg, { root: live.root, directory: bg }, entries, 'rebuild');
  if (!job) {
    rmSync(bg, { recursive: true, force: true });
    return undefined;
  }
  const state: BackgroundState = {
    id: job.id,
    live: relative(dir, live.directory) || '.',
    base: live.root.length,
    started: new Date().toISOString(),
    status: go ? 'running' : 'paused',
  };
  save(dir, state);
  return state;
}

const lockFile = (dir: string) => join(backgroundDir(dir), 'runner.lock');
/** When a process started, as the system words it: a pid used again (after a reboot) is another process. */
function startOf(pid: number): string {
  try {
    if (process.platform !== 'linux') return execFileSync('ps', ['-o', 'lstart=', '-p', String(pid)], { encoding: 'utf8' }).trim();
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    return stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19] ?? '';
  } catch {
    return '';
  }
}
/** The pid of the live process a lock's text names, if there is one. */
function holder(text: string): number | undefined {
  const [, digits, start] = /^(\d+)(?: (.+))?$/.exec(text.trim()) ?? [];
  const pid = Number(digits);
  if (!Number.isSafeInteger(pid) || pid <= 0) return undefined;
  try {
    process.kill(pid, 0);
  } catch (error) {
    if (!record(error) || error.code !== 'EPERM') return undefined;
  }
  return start && startOf(pid) && startOf(pid) !== start ? undefined : pid;
}
const lockText = (dir: string) => {
  try {
    return readFileSync(lockFile(dir), 'utf8');
  } catch (error) {
    if (record(error) && error.code === 'ENOENT') return undefined;
    throw error;
  }
};
/** The pid of the runner at work on this profile's import, if any. */
export const backgroundRunner = (dir: string) => holder(lockText(dir) ?? '');

/**
 * One runner at a time per profile: a lock file naming the runner's process; a dead runner's lock is taken over.
 * link(2) makes it appear complete, and a dead one is moved aside first, so of two takers only one gets it.
 */
function lockRunner(dir: string): () => void {
  const file = lockFile(dir);
  const mine = `${file}.${randomUUID()}`;
  writeFileSync(mine, `${process.pid} ${startOf(process.pid)}`);
  try {
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        linkSync(mine, file);
        return () => rmSync(file, { force: true });
      } catch (error) {
        if (!record(error) || error.code !== 'EEXIST') throw error;
      }
      const text = lockText(dir);
      if (text === undefined) continue;
      const pid = holder(text);
      if (pid) throw new Error(`Another import runner (pid ${pid}) is working on this profile.`);
      const aside = `${mine}.old`;
      try {
        renameSync(file, aside);
        // Not the dead one any more: another taker was faster. It gets its lock back.
        if (readFileSync(aside, 'utf8') !== text) linkSync(aside, file);
      } catch (error) {
        if (!record(error) || (error.code !== 'ENOENT' && error.code !== 'EEXIST')) throw error;
      } finally {
        rmSync(aside, { force: true });
      }
    }
    throw new Error('Could not lock the import runner.');
  } finally {
    rmSync(mine, { force: true });
  }
}

export type RunOutcome =
  | { status: 'ready' }
  | { status: 'paused' }
  | { status: 'rate-limited'; resumeAfter: string; reason: string }
  | { status: 'out-of-credits' | 'no-model'; reason: string };
const NO_CREDITS = {
  status: 'out-of-credits',
  reason: `${OUT_OF_CREDITS} The import keeps what it has built and carries on from there after credits are added.`,
} as const;
/** The import's model is often not the one the app shows (`importModelFor`), so the answer says where it is set. */
const noModel = (error: unknown) =>
  ({
    status: 'no-model',
    reason: `${modelMissing(error)} Choose another one for the import: \`importCompactor\` (provider, model, thinking) in the config.json of the bot's profile. The import keeps what it has built and carries on from there after that.`,
  }) as const;
/** Answers every other call would get too: the run stops at the first. */
const stops = (kind: FailureClass) => kind === 'busy' || kind === 'credits' || kind === 'no-model';
export const INTERRUPTED = 'interrupted';
const grow = (first: number, tries: number, max: number) => Math.min(max, first * 2 ** tries);
/**
 * Builds summaries until done, paused (signal), rate limited, out of credits or without its model. Safe to call again at
 * any time: finished nodes are kept, so a rerun continues where the last one stopped. Refuses before `resumeAfter` unless `force`;
 * out of credits or without its model sets none, since only the user knows when that was put right. `auto` (the import's owner, not a
 * person) never goes on with an import that was paused or failed meanwhile. An abort whose reason is INTERRUPTED (the
 * computer or the daemon goes down) leaves the import running, for its owner to start again; any other pauses it.
 */
export async function runBackground(
  dir: string,
  compress: Compressor,
  signal: AbortSignal,
  progress: (p: ImportProgress) => void = () => {},
  { now = Date.now, force = false, auto = false }: { now?: () => number; force?: boolean; auto?: boolean } = {},
): Promise<RunOutcome> {
  if (!backgroundState(dir)) throw new Error('No background import.');
  const unlock = lockRunner(dir);
  // Read under the lock: a pause or another runner may have come first.
  const found = backgroundState(dir)!;
  const early: RunOutcome | undefined =
    found.status === 'ready'
      ? { status: 'ready' }
      : auto && (found.status === 'paused' || found.status === 'failed')
        ? { status: 'paused' }
        : !force && found.resumeAfter && Date.parse(found.resumeAfter) > now()
          ? { status: 'rate-limited', resumeAfter: found.resumeAfter, reason: found.reason ?? 'rate limited' }
          : undefined;
  if (early) {
    unlock();
    return early;
  }
  const { tries = 0, ...state } = { ...found, resumeAfter: undefined, retryAt: undefined, reason: undefined };
  const stop = new AbortController();
  const abort = () => stop.abort();
  signal.addEventListener('abort', abort, { once: true });
  if (signal.aborted) abort();
  let limited: Extract<RunOutcome, { reason: string }> | undefined;
  let built = 0;
  // After a limit one call decides: the others wait for the first one's answer.
  let first: Promise<unknown> | undefined;
  const ask: Compressor = async (input, callSignal) => {
    if (tries && !built && first)
      await first.catch((error: unknown) => {
        if (stops(classify(error))) throw error;
      });
    const answer = compress(input, callSignal);
    first ??= answer;
    const text = await answer;
    built++;
    return text;
  };
  // The first answer that every other call would get too stops the run: retrying inside a plan's limit only burns the next window.
  const guarded: Compressor = async (input, callSignal) => {
    try {
      return await ask(input, callSignal);
    } catch (error) {
      const kind = classify(error);
      if (stops(kind) && !limited) {
        const { status, retryAfterMs } = failureOf(error);
        limited =
          kind === 'credits'
            ? NO_CREDITS
            : kind === 'no-model'
              ? noModel(error)
              : {
                  status: 'rate-limited',
                  resumeAfter: new Date(now() + (retryAfterMs ?? grow(DEFAULT_PAUSE_MS, built ? 0 : tries, MAX_PAUSE_MS))).toISOString(),
                  reason: `${status}: ${error instanceof Error ? error.message : String(error)}`.slice(0, 300),
                };
        stop.abort();
      }
      throw error;
    }
  };
  save(dir, { ...state, ...(tries ? { tries } : {}), status: 'running' });
  let last = state.progress;
  try {
    await runImport(backgroundDir(dir), guarded, stop.signal, p => progress((last = p)), false);
    save(dir, { ...state, status: 'ready', progress: last });
    return { status: 'ready' };
  } catch (error) {
    if (limited) {
      const wait = grow(SETUP_PAUSE_MS, built ? 0 : tries, MAX_SETUP_PAUSE_MS);
      const retry = limited.status !== 'rate-limited' ? { retryAt: new Date(now() + wait).toISOString() } : {};
      save(dir, { ...state, ...limited, ...retry, tries: (built ? 0 : tries) + 1, progress: last });
      return limited;
    }
    if (stop.signal.aborted) {
      save(dir, { ...state, status: (signal as { reason?: unknown }).reason === INTERRUPTED ? 'running' : 'paused', progress: last });
      return { status: 'paused' };
    }
    save(dir, { ...state, status: 'failed', reason: error instanceof Error ? error.message : String(error), progress: last });
    throw error;
  } finally {
    signal.removeEventListener('abort', abort);
    unlock();
  }
}

/**
 * Activates a built background import. Call only while holding the profile lock with the profile's Memory closed.
 * Messages logged since start are appended after the imported history (they are newer), and the bot's next load
 * summarises just those.
 */
export function finishBackground(dir: string): ImportJob {
  const state = backgroundState(dir);
  const bg = backgroundDir(dir);
  const job = importReady(bg);
  if (!state || state.status !== 'ready' || !job) throw new Error('The background import is not built yet.');
  const live = liveLog(dir);
  if ((relative(dir, live.directory) || '.') !== state.live)
    throw new Error('Memory changed generation since the import started; discard it.');
  const staged = join(bg, job.target);
  const count = records(join(staged, 'main'), () => {}).length;
  const tail = live.root.slice(state.base).map((e, k) => ({ ...e, i: count + k }));
  if (tail.length) atomicWrite(join(staged, 'main', '001-live.jsonl'), tail.map(e => JSON.stringify(e)).join('\n') + '\n');
  mkdirSync(join(dir, 'memories'), { recursive: true, mode: 0o700 });
  renameSync(staged, join(dir, job.target));
  const done = {
    ...job,
    previous: state.live,
    total: count + tail.length,
    completed: new Date().toISOString(),
    background: true,
    liveTail: tail.length,
  };
  atomicWrite(join(dir, 'imports', `${job.id}.json`), JSON.stringify(done, null, 2));
  atomicWrite(join(dir, 'active-memory.json'), JSON.stringify(job.target));
  rmSync(bg, { recursive: true, force: true });
  return job;
}

/** Gives up on an import that cannot go on, saying why (`import resume` tries it again). */
export function failBackground(dir: string, reason: string) {
  const state = backgroundState(dir);
  if (state) save(dir, { ...state, status: 'failed', reason });
}

/** Drops a background import that is not finished. The live memory is untouched. */
export function discardBackground(dir: string) {
  const bg = backgroundDir(dir);
  if (backgroundRunner(dir)) throw new Error('Pause the import runner first.');
  if (pendingImport(bg)) discardImport(bg);
  rmSync(bg, { recursive: true, force: true });
}
export const hasBackground = (dir: string) => existsSync(backgroundDir(dir)) && readdirSync(backgroundDir(dir)).length > 0;

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
/** Stops the runner as Ctrl-C does (its finished summaries are files), or ends it when it does not stop in time. */
async function stopRunner(dir: string, waitMs: number) {
  for (const signal of ['SIGINT', 'SIGKILL'] as const) {
    const pid = backgroundRunner(dir);
    if (!pid || pid === process.pid) return;
    try {
      process.kill(pid, signal);
    } catch {}
    for (const end = Date.now() + waitMs; backgroundRunner(dir) === pid && Date.now() < end;) await sleep(50);
  }
}

export const IMPORT_STEPS = ['status', 'pause', 'resume', 'discard'] as const;
/** `/optchat import <step>` for a bot, whose host runs its import (every engine): the answer to show. */
export async function importStep(dir: string, step: string, { waitMs = 10_000 }: { waitMs?: number } = {}): Promise<string> {
  const state = backgroundState(dir);
  if (step === 'status') return state ? statusText(state) : 'No background import.';
  if (!state) throw new Error('No background import.');
  if (step === 'discard') {
    await stopRunner(dir, waitMs);
    discardBackground(dir);
    return "Background import discarded. The bot's memory is unchanged.";
  }
  if (state.status === 'ready') throw new Error('The import is built already; the bot is about to be switched to it.');
  if (step === 'pause') {
    await stopRunner(dir, waitMs);
    const unlock = lockRunner(dir);
    try {
      const now = backgroundState(dir);
      if (now?.status === 'ready') return statusText(now);
      if (now) save(dir, { ...now, status: 'paused', resumeAfter: undefined, retryAt: undefined, tries: undefined, reason: undefined });
    } finally {
      unlock();
    }
    return 'Import paused; what it has built is kept. /optchat import resume carries on, /optchat import discard drops it.';
  }
  if (step !== 'resume') throw new Error(`Use /optchat import [${IMPORT_STEPS.join('|')}].`);
  if (state.status !== 'paused' && state.status !== 'failed') return statusText(state);
  save(dir, { ...state, status: 'running', reason: undefined });
  return 'The import carries on within a minute or so.';
}

function statusText({ status, progress, reason, resumeAfter }: BackgroundState): string {
  const p = progress ? ` · ${progress.messages} of ${progress.total} messages` : '';
  const stop = '/optchat import pause stops it for now, /optchat import discard drops it.';
  switch (status) {
    case 'ready':
      return 'The background import is built. The bot is switched to it by itself once it has been idle for a while; /optchat import finish does it now, /optchat import discard drops it.';
    case 'paused':
      return `Background import: paused${p}. /optchat import resume carries on, /optchat import discard drops it.`;
    case 'failed':
      return `Background import: failed${p}: ${reason ?? 'no reason given'}\n/optchat import resume tries again, /optchat import discard drops it.`;
    case 'out-of-credits':
      return `Background import: stopped${p}. ${reason ?? OUT_OF_CREDITS} It tries again by itself, about hourly. ${stop}`;
    case 'no-model':
      return `Background import: stopped${p}. ${reason ?? modelMissing(undefined)} It tries again by itself, about hourly. ${stop}`;
    case 'rate-limited':
      return `Background import: waiting for a rate limit${p}. It carries on by itself${resumeAfter ? ` after ${resumeAfter}` : ''}. ${stop}`;
    default:
      return `Background import: running${p}. The bot is switched to it by itself when it is built. ${stop}`;
  }
}
