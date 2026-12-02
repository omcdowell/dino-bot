import { EventEmitter } from "node:events";
import { v4 as uuidv4 } from "uuid";

import type { StreamingTranscriptionSession } from "../../../speech-provider.js";
import { pcm16lePeakAbs, pcm16leToFloat32 } from "../../../audio.js";
import { decodeWithEmptyRetry } from "./parakeet-decode.js";
import type { SherpaOfflineRecognizerEngine } from "./sherpa-offline-recognizer.js";
import {
  findForcedCutWindow,
  joinOverlappingBlocks,
  resolveDictationBlockPolicy,
  wordsFromSherpaResult,
  wordsToText,
  type DictationBlockPolicy,
  type TimedWord,
} from "./dictation-blocks.js";

/** Peak (PCM16) under which a whole block counts as silence and is not decoded. */
const SILENCE_PEAK_THRESHOLD = Number.parseInt(
  process.env.PASEO_DICTATION_SILENCE_PEAK_THRESHOLD ?? "300",
  10,
);
/** A 10 ms window is quiet when its peak is under this share of the block's peak (or the floor). */
const QUIET_RELATIVE_PEAK = 0.1;
const QUIET_WINDOW_MS = 10;

type RealtimeEngine = Pick<
  SherpaOfflineRecognizerEngine,
  "sampleRate" | "provider" | "createStream" | "acceptWaveform" | "decode" | "getResult"
> & { maxCudaAudioSeconds?: number };

/** Two blocks that overlap because the first one was cut at the cap (absolute seconds). */
interface Boundary {
  overlapStart: number;
  overlapEnd: number;
  left: { words: TimedWord[] | null; text: string; emit: (text: string) => void } | null;
  /** The right block was dropped (silence or clear): the left block keeps all its words. */
  abandoned: boolean;
}

interface BlockJob {
  segmentId: string;
  pcm: Buffer;
  startSeconds: number;
  before: Boundary | null;
  after: Boundary | null;
}

interface OpenBlock {
  segmentId: string;
  buf: Buffer;
  bytes: number;
  /** Absolute sample index of the block's first sample. */
  startSample: number;
  peak: number;
  windowPeaks: number[];
  /** Peak of the trailing, not yet complete 10 ms window. */
  openWindowPeak: number;
  openWindowBytes: number;
  trailingQuietWindows: number;
  before: Boundary | null;
  /** Live preview: text frozen before previewAnchorSample; only audio after it is re-decoded. */
  previewAnchorSample: number;
  previewPrefix: string;
}

/**
 * Dictation session for local Parakeet (sherpa offline recognizer). It segments the audio itself
 * into big blocks (see dictation-blocks.ts): a block is committed at a pause once it is long
 * enough, or at the cap with an overlap into the next block. Committed blocks are decoded in the
 * background while the user keeps talking, so stopping only waits for the last block. Live
 * partials decode only a trailing window of the open block.
 */
export class SherpaParakeetRealtimeTranscriptionSession
  extends EventEmitter
  implements StreamingTranscriptionSession
{
  private readonly engine: RealtimeEngine;
  private connected = false;

  public readonly requiredSampleRate: number;
  /** The caller must not cut segments: this session commits its own blocks. */
  public readonly managesSegments = true;
  public readonly policy: DictationBlockPolicy;

  private readonly minDecodeIntervalMs: number;
  private readonly windowBytes: number;
  private block: OpenBlock | null = null;
  private previousSegmentId: string | null = null;
  private totalSamples = 0;
  private lastPreviewText = "";
  private previewDirty = false;
  private lastPreviewAt = 0;

  private readonly jobs: BlockJob[] = [];
  private timer: ReturnType<typeof setTimeout> | null = null;
  private timerDue = 0;
  private running = false;
  private idleWaiters: Array<() => void> = [];

  constructor(params: {
    engine: RealtimeEngine;
    minDecodeIntervalMs?: number;
    policy?: Partial<DictationBlockPolicy>;
    env?: NodeJS.ProcessEnv;
  }) {
    super();
    this.engine = params.engine;
    this.requiredSampleRate = this.engine.sampleRate;
    this.minDecodeIntervalMs = params.minDecodeIntervalMs ?? 350;
    this.policy = {
      ...resolveDictationBlockPolicy({
        provider: this.engine.provider,
        env: params.env,
        maxCudaAudioSeconds: this.engine.maxCudaAudioSeconds,
      }),
      ...params.policy,
    };
    this.windowBytes = Math.max(
      2,
      Math.round((this.engine.sampleRate * QUIET_WINDOW_MS) / 1000) * 2,
    );
  }

  async connect(): Promise<void> {
    if (this.connected) {
      return;
    }
    this.connected = true;
    this.block = this.newBlock(this.totalSamples, null);
  }

  appendPcm16(chunk: Buffer): void {
    if (!this.connected || !this.block) {
      this.emit("error", new Error("Parakeet realtime session not connected"));
      return;
    }
    try {
      this.appendToBlock(this.block, chunk);
      this.totalSamples += chunk.length >> 1;
      this.maybeCutBlock();
      this.previewDirty = true;
      this.schedule(
        this.jobs.length > 0
          ? 0
          : Math.max(0, this.minDecodeIntervalMs - (Date.now() - this.lastPreviewAt)),
      );
    } catch (err) {
      this.emit("error", err instanceof Error ? err : new Error(String(err)));
    }
  }

  /** Caller-requested commit (stop): seal the open block, decode it after the earlier ones. */
  commit(): void {
    if (!this.connected || !this.block) {
      this.emit("error", new Error("Parakeet realtime session not connected"));
      return;
    }
    this.previewDirty = false;
    this.sealBlock(this.block, this.block.bytes, null, false);
    this.block = this.newBlock(this.totalSamples, null);
  }

  clear(): void {
    if (!this.connected || !this.block) {
      return;
    }
    this.abandon(this.block.before);
    this.block = this.newBlock(this.totalSamples, null);
    this.previewDirty = false;
    this.lastPreviewText = "";
  }

  close(): void {
    this.connected = false;
    this.block = null;
    this.jobs.length = 0;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.resolveIdle();
  }

  /** Resolves once every committed block is decoded (tests, bench). */
  whenIdle(): Promise<void> {
    if (!this.running && this.jobs.length === 0) return Promise.resolve();
    return new Promise((resolve) => this.idleWaiters.push(resolve));
  }

  // ------------------------------------------------------------------ segmentation

  private newBlock(startSample: number, before: Boundary | null): OpenBlock {
    return {
      segmentId: uuidv4(),
      buf: Buffer.alloc(0),
      bytes: 0,
      startSample,
      peak: 0,
      windowPeaks: [],
      openWindowPeak: 0,
      openWindowBytes: 0,
      trailingQuietWindows: 0,
      before,
      previewAnchorSample: before
        ? Math.round(before.overlapEnd * this.engine.sampleRate)
        : startSample,
      previewPrefix: "",
    };
  }

  private quietThreshold(block: OpenBlock): number {
    return Math.max(SILENCE_PEAK_THRESHOLD, block.peak * QUIET_RELATIVE_PEAK);
  }

  private appendToBlock(block: OpenBlock, chunk: Buffer): void {
    if (block.bytes + chunk.length > block.buf.length) {
      const grown = Buffer.alloc(Math.max(block.bytes + chunk.length, block.buf.length * 2, 64000));
      block.buf.copy(grown, 0, 0, block.bytes);
      block.buf = grown;
    }
    chunk.copy(block.buf, block.bytes);
    block.bytes += chunk.length;
    block.peak = Math.max(block.peak, pcm16lePeakAbs(chunk));
    const threshold = this.quietThreshold(block);
    let offset = 0;
    while (offset < chunk.length) {
      const take = Math.min(this.windowBytes - block.openWindowBytes, chunk.length - offset);
      block.openWindowPeak = Math.max(
        block.openWindowPeak,
        pcm16lePeakAbs(chunk.subarray(offset, offset + take)),
      );
      block.openWindowBytes += take;
      offset += take;
      if (block.openWindowBytes >= this.windowBytes) {
        block.windowPeaks.push(block.openWindowPeak);
        block.trailingQuietWindows =
          block.openWindowPeak < threshold ? block.trailingQuietWindows + 1 : 0;
        block.openWindowPeak = 0;
        block.openWindowBytes = 0;
      }
    }
  }

  private blockSeconds(block: OpenBlock): number {
    return block.bytes / 2 / this.engine.sampleRate;
  }

  private maybeCutBlock(): void {
    const block = this.block!;
    const seconds = this.blockSeconds(block);
    if (seconds < this.policy.minBlockSeconds) return;
    const inPause = block.trailingQuietWindows * QUIET_WINDOW_MS >= this.policy.pauseMs;
    if (inPause) {
      // Pause cut: no overlap, the next block starts where this one ends.
      if (block.peak < SILENCE_PEAK_THRESHOLD) {
        this.abandon(block.before);
      } else {
        this.sealBlock(block, block.bytes, null, true);
      }
      this.block = this.newBlock(this.totalSamples, null);
      return;
    }
    if (seconds >= this.policy.maxBlockSeconds) {
      this.forcedCut(block);
    }
  }

  /** At the cap: cut at the longest quiet run in the last N s and overlap the next block. */
  private forcedCut(block: OpenBlock): void {
    const sr = this.engine.sampleRate;
    const searchWindows = Math.round((this.policy.forcedCutSearchSeconds * 1000) / QUIET_WINDOW_MS);
    const cutWindow = findForcedCutWindow(
      block.windowPeaks,
      block.windowPeaks.length - searchWindows,
      this.quietThreshold(block),
    );
    const cutByte = Math.min(block.bytes, cutWindow * this.windowBytes);
    const overlapBytes = Math.round(this.policy.overlapSeconds * sr) * 2;
    const nextStartByte = Math.max(0, cutByte - overlapBytes);
    const boundary: Boundary = {
      overlapStart: (block.startSample + nextStartByte / 2) / sr,
      overlapEnd: (block.startSample + cutByte / 2) / sr,
      left: null,
      abandoned: false,
    };
    const rest = Buffer.from(block.buf.subarray(nextStartByte, block.bytes));
    this.sealBlock(block, cutByte, boundary, true);
    const next = this.newBlock(block.startSample + nextStartByte / 2, boundary);
    this.appendToBlock(next, rest);
    this.block = next;
  }

  private sealBlock(block: OpenBlock, bytes: number, after: Boundary | null, auto: boolean): void {
    const job: BlockJob = {
      segmentId: block.segmentId,
      pcm: block.buf.subarray(0, bytes),
      startSeconds: block.startSample / this.engine.sampleRate,
      before: block.before,
      after,
    };
    this.emit("committed", {
      segmentId: job.segmentId,
      previousSegmentId: this.previousSegmentId,
      ...(auto ? { auto: true } : {}),
    });
    this.previousSegmentId = job.segmentId;
    this.lastPreviewText = "";
    this.jobs.push(job);
    this.schedule();
  }

  private abandon(boundary: Boundary | null): void {
    if (!boundary) return;
    boundary.abandoned = true;
    if (boundary.left) {
      boundary.left.emit(boundary.left.text);
      boundary.left = null;
    }
  }

  // ------------------------------------------------------------------ decoding

  private schedule(delayMs = 0): void {
    if (this.running || !this.connected) return;
    const due = Date.now() + delayMs;
    if (this.timer) {
      // A committed block must not wait behind a throttled preview.
      if (this.timerDue <= due) return;
      clearTimeout(this.timer);
    }
    this.timerDue = due;
    this.timer = setTimeout(() => {
      this.timer = null;
      this.runNext();
    }, delayMs);
  }

  /** One decode per turn of the event loop, so incoming audio is never starved. */
  private runNext(): void {
    if (!this.connected) return;
    this.running = true;
    let delay = 0;
    try {
      const job = this.jobs.shift();
      if (job) {
        this.processJob(job);
      } else if (this.previewDirty && this.block) {
        const wait = this.minDecodeIntervalMs - (Date.now() - this.lastPreviewAt);
        if (wait > 0) {
          delay = wait;
        } else {
          this.previewDirty = false;
          this.runPreview(this.block);
          this.lastPreviewAt = Date.now();
        }
      }
    } catch (err) {
      this.emit("error", err instanceof Error ? err : new Error(String(err)));
    } finally {
      this.running = false;
    }
    if (this.jobs.length > 0) {
      this.schedule(0);
      return;
    }
    this.resolveIdle();
    if (this.previewDirty) this.schedule(delay);
  }

  private resolveIdle(): void {
    if (this.running || this.jobs.length > 0) return;
    const waiters = this.idleWaiters;
    this.idleWaiters = [];
    for (const resolve of waiters) resolve();
  }

  private processJob(job: BlockJob): void {
    let words: TimedWord[] | null = [];
    let text = "";
    if (job.pcm.length > 0 && pcm16lePeakAbs(job.pcm) >= SILENCE_PEAK_THRESHOLD) {
      const result = this.decodePcm(job.pcm);
      text = resultText(result);
      words = wordsFromSherpaResult(result, job.startSeconds);
    } else {
      // Silence: the previous block keeps all of its words.
      this.abandon(job.before);
    }

    const before = job.before;
    if (before?.left && !before.abandoned) {
      const left = before.left;
      before.left = null;
      if (left.words && words) {
        const joined = joinOverlappingBlocks(
          left.words,
          words,
          before.overlapStart,
          before.overlapEnd,
        );
        left.emit(wordsToText(joined.left));
        words = joined.right;
        text = wordsToText(words);
      } else {
        left.emit(left.text);
      }
    }

    const emitFinal = (transcript: string) => {
      if (!this.connected) return;
      this.emit("transcript", { segmentId: job.segmentId, transcript, isFinal: true });
    };
    const after = job.after;
    if (after && !after.abandoned) {
      // Our tail is also the next block's head; the join decides who keeps which word.
      after.left = { words, text, emit: emitFinal };
      return;
    }
    emitFinal(words ? wordsToText(words) : text);
  }

  private runPreview(block: OpenBlock): void {
    const sr = this.engine.sampleRate;
    const fromSample = Math.max(block.previewAnchorSample, block.startSample);
    const fromByte = (fromSample - block.startSample) * 2;
    if (fromByte >= block.bytes) return;
    const pcm = block.buf.subarray(fromByte, block.bytes);
    const windowStart = fromSample / sr;
    const windowEnd = (block.startSample + block.bytes / 2) / sr;
    let windowText = "";
    let words: TimedWord[] | null = null;
    if (pcm16lePeakAbs(pcm) >= SILENCE_PEAK_THRESHOLD) {
      const result = this.decodePcm(pcm);
      windowText = resultText(result);
      words = wordsFromSherpaResult(result, windowStart);
    }
    const text = joinText(block.previewPrefix, windowText);
    if (text !== this.lastPreviewText) {
      this.lastPreviewText = text;
      this.emit("transcript", { segmentId: block.segmentId, transcript: text, isFinal: false });
    }

    // Keep the window short: freeze words that ended well before the end of the audio.
    const windowSeconds = windowEnd - windowStart;
    if (windowSeconds <= this.policy.previewWindowSeconds) return;
    const freezeBefore = windowEnd - this.policy.previewWindowSeconds / 3;
    let anchor = freezeBefore;
    if (words) {
      let k = -1;
      while (k + 1 < words.length && words[k + 1]!.end <= freezeBefore) k += 1;
      if (k >= 0) {
        const nextStart = words[k + 1]?.start ?? freezeBefore;
        anchor = (words[k]!.end + Math.max(words[k]!.end, nextStart)) / 2;
        block.previewPrefix = joinText(block.previewPrefix, wordsToText(words.slice(0, k + 1)));
      }
    } else {
      // No timestamps: freeze the whole window rather than let it grow.
      anchor = windowEnd;
      block.previewPrefix = text;
    }
    block.previewAnchorSample = Math.round(anchor * sr);
  }

  private decodePcm(pcm16: Buffer): unknown {
    const peak = pcm16lePeakAbs(pcm16);
    const peakFloat = peak / 32768.0;
    const targetPeak = 0.6;
    const maxGain = 50;
    const gain =
      peakFloat > 0 && peakFloat < targetPeak ? Math.min(maxGain, targetPeak / peakFloat) : 1;

    const floatSamples = pcm16leToFloat32(pcm16, gain);
    return decodeWithEmptyRetry(this.engine, this.engine.sampleRate, floatSamples);
  }
}

function resultText(result: unknown): string {
  return String(
    (typeof result === "object" && result && "text" in result
      ? (result as { text?: unknown }).text
      : undefined) ??
      result ??
      "",
  ).trim();
}

function joinText(a: string, b: string): string {
  return `${a} ${b}`.replace(/\s+/g, " ").trim();
}
