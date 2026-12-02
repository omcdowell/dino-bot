/**
 * Dictation "big blocks" (DT4): the realtime Parakeet session decodes a dictation as a few long
 * blocks instead of 15 s segments, so sentences are never split and no word is lost at a cut.
 *
 * - A block is committed only at a pause (>= pauseMs of quiet) once it is >= minBlockSeconds.
 * - A block is never longer than maxBlockSeconds (GPU memory / CPU cost). At the cap it is cut at
 *   the longest quiet run in the last forcedCutSearchSeconds, never at an exact time.
 * - Only a forced cut overlaps the next block by overlapSeconds; both blocks are decoded and
 *   joined by word timestamps so each boundary word appears exactly once.
 *
 * Pure helpers live here so they can be unit tested without a model.
 */
import type { SherpaExecutionProvider } from "./sherpa-runtime-env.js";

export interface DictationBlockPolicy {
  minBlockSeconds: number;
  maxBlockSeconds: number;
  pauseMs: number;
  forcedCutSearchSeconds: number;
  overlapSeconds: number;
  /** Live preview decodes only the trailing window; older words are frozen. */
  previewWindowSeconds: number;
}

export const DEFAULT_DICTATION_BLOCK_MIN_SECONDS = 60;
/** Measured (DT3): fp32 on a 6 GB card OOMs between 219 s and 239 s; CPU RTF/RAM grow past 120 s. */
export const DEFAULT_DICTATION_BLOCK_MAX_SECONDS: Record<SherpaExecutionProvider, number> = {
  cuda: 180,
  cpu: 120,
};
/** Parakeet's positional encoding stops at ~400 s; stay well under it. */
const CPU_BLOCK_HARD_LIMIT_SECONDS = 300;
export const DEFAULT_DICTATION_BLOCK_PAUSE_MS = 600;
export const DICTATION_FORCED_CUT_SEARCH_SECONDS = 30;
export const DICTATION_FORCED_CUT_OVERLAP_SECONDS = 5;
export const DICTATION_PREVIEW_WINDOW_SECONDS = 12;

function envNumber(value: string | undefined): number | null {
  if (value === undefined || value.trim() === "") return null;
  const parsed = Number.parseFloat(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

export function resolveDictationBlockPolicy(options: {
  provider: SherpaExecutionProvider;
  env?: NodeJS.ProcessEnv;
  /** cuda: blocks longer than this would be decoded on the CPU fallback; never exceed it. */
  maxCudaAudioSeconds?: number;
}): DictationBlockPolicy {
  const env = options.env ?? process.env;
  const hardLimit =
    options.provider === "cuda"
      ? (options.maxCudaAudioSeconds ?? DEFAULT_DICTATION_BLOCK_MAX_SECONDS.cuda)
      : CPU_BLOCK_HARD_LIMIT_SECONDS;
  const maxBlockSeconds = Math.min(
    hardLimit,
    envNumber(env.PASEO_DICTATION_BLOCK_MAX_SECONDS) ??
      DEFAULT_DICTATION_BLOCK_MAX_SECONDS[options.provider],
  );
  const forcedCutSearchSeconds = Math.min(DICTATION_FORCED_CUT_SEARCH_SECONDS, maxBlockSeconds / 2);
  return {
    minBlockSeconds: Math.min(
      maxBlockSeconds,
      envNumber(env.PASEO_DICTATION_BLOCK_MIN_SECONDS) ?? DEFAULT_DICTATION_BLOCK_MIN_SECONDS,
    ),
    maxBlockSeconds,
    pauseMs: envNumber(env.PASEO_DICTATION_BLOCK_PAUSE_MS) ?? DEFAULT_DICTATION_BLOCK_PAUSE_MS,
    forcedCutSearchSeconds,
    overlapSeconds: Math.min(DICTATION_FORCED_CUT_OVERLAP_SECONDS, forcedCutSearchSeconds / 2),
    previewWindowSeconds: DICTATION_PREVIEW_WINDOW_SECONDS,
  };
}

/**
 * Where to cut a block that reached the cap: the middle of the longest run of quiet windows at
 * or after fromWindow; without any quiet window, the quietest window (latest on ties).
 * Returns a window index; the cut is at the start of that window.
 */
export function findForcedCutWindow(
  windowPeaks: ArrayLike<number>,
  fromWindow: number,
  quietThreshold: number,
): number {
  const n = windowPeaks.length;
  const from = Math.max(0, Math.min(n - 1, fromWindow));
  let bestStart = -1;
  let bestLen = 0;
  let runStart = -1;
  for (let w = from; w <= n; w++) {
    const quiet = w < n && windowPeaks[w]! < quietThreshold;
    if (quiet && runStart < 0) runStart = w;
    if (!quiet && runStart >= 0) {
      const len = w - runStart;
      if (len >= bestLen) {
        bestLen = len;
        bestStart = runStart;
      }
      runStart = -1;
    }
  }
  if (bestStart >= 0) {
    return bestStart + Math.floor(bestLen / 2);
  }
  let minW = from;
  for (let w = from; w < n; w++) {
    if (windowPeaks[w]! <= windowPeaks[minW]!) minW = w;
  }
  return minW;
}

/** A recognized word on the dictation's absolute timeline. text keeps its leading space. */
export interface TimedWord {
  text: string;
  start: number;
  end: number;
}

interface SherpaTimedResult {
  text?: unknown;
  tokens?: unknown;
  timestamps?: unknown;
  durations?: unknown;
}

/**
 * Words from a sherpa transducer result (BPE tokens; a token with a leading space starts a
 * word, punctuation tokens attach to the previous word). Null without token timestamps.
 */
export function wordsFromSherpaResult(result: unknown, offsetSeconds: number): TimedWord[] | null {
  if (!result || typeof result !== "object") return null;
  const r = result as SherpaTimedResult;
  if (!Array.isArray(r.tokens) || !Array.isArray(r.timestamps)) return null;
  const tokens = r.tokens as unknown[];
  const timestamps = r.timestamps as unknown[];
  if (tokens.length !== timestamps.length) return null;
  const durations = Array.isArray(r.durations) ? (r.durations as unknown[]) : [];
  const words: TimedWord[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const token = String(tokens[i] ?? "").replace(/\u2581/g, " ");
    if (token.length === 0) continue;
    const start = Number(timestamps[i]) + offsetSeconds;
    const duration = Number(durations[i]);
    const nextTs = Number(timestamps[i + 1]);
    let length = 0.08;
    if (Number.isFinite(duration) && duration > 0) length = duration;
    else if (Number.isFinite(nextTs)) length = Math.max(0, nextTs + offsetSeconds - start);
    const end = start + length;
    const last = words[words.length - 1];
    if (!last || token.startsWith(" ")) {
      words.push({ text: token.startsWith(" ") ? token : ` ${token}`, start, end });
    } else {
      last.text += token;
      last.end = Math.max(last.end, end);
    }
  }
  return words;
}

export function wordsToText(words: readonly TimedWord[]): string {
  return words
    .map((w) => w.text)
    .join("")
    .replace(/\s+/g, " ")
    .trim();
}

function normWord(text: string): string {
  return text.toLowerCase().replace(/[^\p{L}\p{N}']/gu, "");
}

/**
 * Join two blocks that overlap on [overlapStart, overlapEnd] (absolute seconds). Splits at the
 * widest gap where neither decode has a word (away from both blocks' cut edges, where words can
 * be clipped), so each boundary word comes from exactly one block. Without such a gap it splits
 * in the middle and drops a duplicated boundary word.
 */
export function joinOverlappingBlocks(
  left: readonly TimedWord[],
  right: readonly TimedWord[],
  overlapStart: number,
  overlapEnd: number,
): { left: TimedWord[]; right: TimedWord[]; split: number } {
  const span = Math.max(0, overlapEnd - overlapStart);
  const margin = Math.min(1, span / 4);
  const lo = overlapStart + margin;
  const hi = overlapEnd - margin;
  const intervals = [...left, ...right]
    .filter((w) => w.end > lo && w.start < hi)
    .map((w) => [Math.max(lo, w.start), Math.min(hi, w.end)] as const)
    .sort((a, b) => a[0] - b[0]);
  let bestGap = 0;
  let split = (overlapStart + overlapEnd) / 2;
  let cursor = lo;
  for (const [s, e] of [...intervals, [hi, hi] as const]) {
    if (s - cursor > bestGap) {
      bestGap = s - cursor;
      split = (cursor + s) / 2;
    }
    cursor = Math.max(cursor, e);
  }
  if (bestGap > 0) {
    const mid = (w: TimedWord) => (w.start + w.end) / 2;
    return {
      left: left.filter((w) => mid(w) < split),
      right: right.filter((w) => mid(w) >= split),
      split,
    };
  }
  // No clean gap (words run together). Split at the start of the left block's word nearest the
  // middle; the right block keeps every word not wholly before it. That errs towards a duplicate,
  // and a duplicated boundary word is dropped by text, so no word goes missing.
  const middle = (overlapStart + overlapEnd) / 2;
  const inRegion = left.filter((w) => w.start >= lo && w.start <= hi);
  if (inRegion.length > 0) {
    split = inRegion.reduce((best, w) =>
      Math.abs(w.start - middle) < Math.abs(best.start - middle) ? w : best,
    ).start;
  }
  const keptLeft = left.filter((w) => w.start < split);
  const keptRight = right.filter((w) => w.end > split + 0.04);
  const l = keptLeft[keptLeft.length - 1];
  const r = keptRight[0];
  if (l && r && normWord(l.text) === normWord(r.text) && r.start < split - 0.04) {
    keptRight.shift();
  }
  return { left: keptLeft, right: keptRight, split };
}
