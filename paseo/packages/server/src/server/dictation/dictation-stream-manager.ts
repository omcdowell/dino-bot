import type pino from "pino";
import { v4 as uuidv4 } from "uuid";
import {
  createDictationDebugChunkWriter,
  maybePersistDictationDebugAudio,
  type DictationDebugChunkWriter,
} from "../agent/dictation-debug.js";
import { isPaseoDictationDebugEnabled } from "../agent/recordings-debug.js";
import { Pcm16MonoResampler } from "../agent/pcm16-resampler.js";
import type {
  SpeechToTextProvider,
  StreamingTranscriptionSession,
} from "../speech/speech-provider.js";
import { toResolver, type Resolvable } from "../speech/provider-resolver.js";
import { parsePcmRateFromFormat, pcm16lePeakAbs } from "../speech/audio.js";
import {
  createDictationAudioDecoder,
  type DictationAudioDecoder,
} from "./dictation-audio-decoder.js";

const PCM_CHANNELS = 1;
const PCM_BITS_PER_SAMPLE = 16;
const DEFAULT_DICTATION_FINAL_TIMEOUT_MS = 10000;
const DEFAULT_DICTATION_AUTO_COMMIT_SECONDS = 15;
const DICTATION_FINAL_TIMEOUT_MAX_MS = 5 * 60 * 1000;
const DICTATION_FINAL_TIMEOUT_PER_PENDING_SEGMENT_MS = 15 * 1000;
const DICTATION_FINAL_TIMEOUT_PER_PENDING_AUDIO_SECOND_MS = 1500;
const DICTATION_FINAL_TIMEOUT_PER_MISSING_SEQ_MS = 250;
/**
 * How long a stream whose socket went away stays resumable. Matches the session's reconnect
 * grace (EXTERNAL_SESSION_DISCONNECT_GRACE_MS); after it the session itself is gone.
 */
const DEFAULT_DICTATION_RESUME_GRACE_MS = 90_000;
/**
 * How long a sent transcript is kept for a client that lost it with its socket. The app keeps the
 * audio and retries on the same dictationId until the text lands, possibly after a long offline
 * spell; past this the retry transcribes again (same text, one more STT pass).
 */
const COMPLETED_DICTATION_TTL_MS = 15 * 60_000;
const COMPLETED_DICTATION_LIMIT = 32;
const DICTATION_SILENCE_PEAK_THRESHOLD = Number.parseInt(
  process.env.PASEO_DICTATION_SILENCE_PEAK_THRESHOLD ?? "300",
  10,
);
/**
 * Sessions that cut their own segments (managesSegments, local Parakeet: big blocks at long
 * pauses) are never auto-committed here; the manager only commits at finish. For the others:
 * auto-commit cuts the audio into segments that are decoded on their own, so a cut inside a word
 * or sentence costs that word and the punctuation around it. Past the soft limit
 * (autoCommitSeconds) a segment is only cut in a pause: DICTATION_COMMIT_QUIET_MS of audio whose
 * 10 ms windows all stay under DICTATION_QUIET_RELATIVE_PEAK of the segment's peak. Without a
 * pause it is cut anyway at the hard limit (autoCommitMaxSeconds, default 2x the soft limit).
 */
const DEFAULT_DICTATION_AUTO_COMMIT_MAX_FACTOR = 2;
const DEFAULT_DICTATION_COMMIT_QUIET_MS = 150;
const DICTATION_QUIET_WINDOW_MS = 10;
const DICTATION_QUIET_RELATIVE_PEAK = 0.1;

function parseNonNegativeNumber(value: string | undefined): number | null {
  if (value === undefined) {
    return null;
  }
  const parsed = Number.parseFloat(value);
  if (!Number.isFinite(parsed) || parsed < 0) {
    return null;
  }
  return parsed;
}

function convertPCMToWavBuffer(
  pcmBuffer: Buffer,
  sampleRate: number,
  channels: number,
  bitsPerSample: number,
): Buffer {
  const headerSize = 44;
  const wavBuffer = Buffer.alloc(headerSize + pcmBuffer.length);
  const byteRate = (sampleRate * channels * bitsPerSample) / 8;
  const blockAlign = (channels * bitsPerSample) / 8;

  wavBuffer.write("RIFF", 0);
  wavBuffer.writeUInt32LE(36 + pcmBuffer.length, 4);
  wavBuffer.write("WAVE", 8);
  wavBuffer.write("fmt ", 12);
  wavBuffer.writeUInt32LE(16, 16);
  wavBuffer.writeUInt16LE(1, 20);
  wavBuffer.writeUInt16LE(channels, 22);
  wavBuffer.writeUInt32LE(sampleRate, 24);
  wavBuffer.writeUInt32LE(byteRate, 28);
  wavBuffer.writeUInt16LE(blockAlign, 32);
  wavBuffer.writeUInt16LE(bitsPerSample, 34);
  wavBuffer.write("data", 36);
  wavBuffer.writeUInt32LE(pcmBuffer.length, 40);
  pcmBuffer.copy(wavBuffer, 44);

  return wavBuffer;
}

export interface DictationStreamState {
  dictationId: string;
  /** The manager (one per socket) that gets this stream's messages; null while parked. */
  owner: DictationStreamManager | null;
  /** Set while parked (socket gone): closes the stream if nobody resumes it in time. */
  parkTimer: ReturnType<typeof setTimeout> | null;
  sessionId: string;
  inputFormat: string;
  /** PCM passthrough or Opus -> PCM16 at inputRate; fed in seq order. */
  decoder: DictationAudioDecoder;
  /** True once the STT session is connected; audio received before that waits in receivedChunks. */
  ready: boolean;
  /** Settles once the start finished connecting: true when ready, false when it failed. */
  whenReady: Promise<boolean>;
  stt: StreamingTranscriptionSession;
  inputRate: number;
  outputRate: number;
  resampler: Pcm16MonoResampler | null;
  debugAudioChunks: Buffer[];
  debugRecordingPath: string | null;
  debugChunkWriter: DictationDebugChunkWriter | null;
  receivedChunks: Map<number, Buffer>;
  nextSeqToForward: number;
  ackSeq: number;
  /** Soft limit: past it a segment is committed at the next pause. */
  autoCommitBytes: number;
  /** Hard limit: committed here even without a pause. */
  autoCommitMaxBytes: number;
  bytesSinceCommit: number;
  peakSinceCommit: number;
  /** Length of the quiet run at the end of the uncommitted audio. */
  trailingQuietBytes: number;
  committedSegmentIds: string[];
  transcriptsBySegmentId: Map<string, string>;
  finalTranscriptSegmentIds: Set<string>;
  inFlightCommitCount: number;
  awaitingFinalCommit: boolean;
  finishRequested: boolean;
  finishSealed: boolean;
  finalSeq: number | null;
  finalTimeout: ReturnType<typeof setTimeout> | null;
}

export type DictationStreamOutboundMessage =
  | {
      type: "dictation_stream_ack";
      payload: { dictationId: string; ackSeq: number; resumed?: boolean };
    }
  | {
      type: "dictation_stream_finish_accepted";
      payload: { dictationId: string; timeoutMs: number };
    }
  | { type: "dictation_stream_partial"; payload: { dictationId: string; text: string } }
  | {
      type: "dictation_stream_final";
      payload: { dictationId: string; text: string; debugRecordingPath?: string };
    }
  | {
      type: "dictation_stream_error";
      payload: {
        dictationId: string;
        error: string;
        retryable: boolean;
        debugRecordingPath?: string;
      };
    }
  | {
      type: "activity_log";
      payload: {
        id: string;
        timestamp: Date;
        type: "system";
        content: string;
        metadata: Record<string, unknown>;
      };
    };

/**
 * The dictation streams of one client session, shared by the per-socket managers so a stream
 * outlives the socket that started it (see DictationStreamManager.cleanupAll).
 */
export class DictationStreamRegistry extends Map<string, DictationStreamState> {
  /**
   * Transcripts already sent, by dictationId. A client that missed the final (socket gone while
   * parked, or before the final arrived) resumes and finishes again; it gets this text back
   * instead of a "not started" error or a second transcription.
   */
  readonly completed = new Map<string, CompletedDictation>();
}

interface CompletedDictation {
  format: string;
  finalSeq: number;
  text: string;
  expiresAt: number;
}

export function createDictationStreamRegistry(): DictationStreamRegistry {
  return new DictationStreamRegistry();
}

export class DictationStreamManager {
  private readonly logger: pino.Logger;
  private readonly ownEmit: (msg: DictationStreamOutboundMessage) => void;
  private readonly sessionId: string;
  private readonly resolveStt: () => SpeechToTextProvider | null;
  private readonly language: string;
  private readonly finalTimeoutMs: number;
  private readonly autoCommitSeconds: number;
  private readonly autoCommitMaxSeconds: number;
  private readonly commitQuietMs: number;
  private readonly onIdle: (() => void) | undefined;
  private readonly streams: DictationStreamRegistry;
  private readonly resumeGraceMs: number;

  constructor(params: {
    logger: pino.Logger;
    emit: (msg: DictationStreamOutboundMessage) => void;
    sessionId: string;
    stt: Resolvable<SpeechToTextProvider | null>;
    language?: string;
    finalTimeoutMs?: number;
    autoCommitSeconds?: number;
    /** Hard segment limit; default 2x autoCommitSeconds. */
    autoCommitMaxSeconds?: number;
    /** Pause length that lets a segment past autoCommitSeconds be committed. */
    commitQuietMs?: number;
    onIdle?: () => void;
    /** Session-wide registry; omitted = private to this manager (streams die with it). */
    streams?: DictationStreamRegistry;
    resumeGraceMs?: number;
  }) {
    this.onIdle = params.onIdle;
    this.logger = params.logger.child({ component: "dictation-stream-manager" });
    this.ownEmit = params.emit;
    this.streams = params.streams ?? createDictationStreamRegistry();
    // Only a shared registry can hand a stream to the next socket; a private one closes on cleanup.
    this.resumeGraceMs = params.streams
      ? (params.resumeGraceMs ??
        parseNonNegativeNumber(process.env.PASEO_DICTATION_RESUME_GRACE_MS) ??
        DEFAULT_DICTATION_RESUME_GRACE_MS)
      : 0;
    this.sessionId = params.sessionId;
    this.resolveStt = toResolver(params.stt);
    this.language = params.language ?? "en";
    this.finalTimeoutMs = params.finalTimeoutMs ?? DEFAULT_DICTATION_FINAL_TIMEOUT_MS;
    this.autoCommitSeconds =
      params.autoCommitSeconds ??
      parseNonNegativeNumber(process.env.PASEO_DICTATION_AUTO_COMMIT_SECONDS) ??
      DEFAULT_DICTATION_AUTO_COMMIT_SECONDS;
    this.autoCommitMaxSeconds = Math.max(
      this.autoCommitSeconds,
      params.autoCommitMaxSeconds ??
        parseNonNegativeNumber(process.env.PASEO_DICTATION_AUTO_COMMIT_MAX_SECONDS) ??
        this.autoCommitSeconds * DEFAULT_DICTATION_AUTO_COMMIT_MAX_FACTOR,
    );
    this.commitQuietMs =
      params.commitQuietMs ??
      parseNonNegativeNumber(process.env.PASEO_DICTATION_COMMIT_QUIET_MS) ??
      DEFAULT_DICTATION_COMMIT_QUIET_MS;
  }

  get hasDemand(): boolean {
    for (const state of this.streams.values()) {
      if (state.owner === this) return true;
    }
    return false;
  }

  /**
   * This manager's socket is gone. Its ready streams are parked (kept, STT running, messages
   * dropped) for the resume grace so a reconnecting client can resume them; the rest close.
   */
  public cleanupAll(): void {
    const failures: unknown[] = [];
    for (const [dictationId, state] of this.streams) {
      if (state.owner !== this) continue;
      try {
        if (state.ready && this.resumeGraceMs > 0) {
          this.parkDictationStream(state);
        } else {
          this.cleanupDictationStream(dictationId);
        }
      } catch (error) {
        failures.push(error);
      }
    }
    if (failures.length) throw new AggregateError(failures, "Dictation cleanup failed");
  }

  private parkDictationStream(state: DictationStreamState): void {
    state.owner = null;
    if (state.parkTimer) clearTimeout(state.parkTimer);
    state.parkTimer = setTimeout(() => {
      if (this.streams.get(state.dictationId) !== state || state.owner !== null) return;
      this.logger.debug({ dictationId: state.dictationId }, "Parked dictation stream expired");
      this.cleanupDictationStream(state.dictationId);
    }, this.resumeGraceMs);
    state.parkTimer.unref?.();
    this.logger.debug(
      { dictationId: state.dictationId, ackSeq: state.ackSeq, graceMs: this.resumeGraceMs },
      "Dictation stream parked until its client resumes",
    );
  }

  /** Messages for a stream go to its current owner (dropped while parked). */
  private emit(msg: DictationStreamOutboundMessage): void {
    const dictationId =
      msg.type === "activity_log"
        ? (msg.payload.metadata.dictationId as string | undefined)
        : msg.payload.dictationId;
    const state = dictationId === undefined ? undefined : this.streams.get(dictationId);
    if (!state) {
      this.ownEmit(msg);
      return;
    }
    state.owner?.ownEmit(msg);
  }

  public async handleStart(
    dictationId: string,
    format: string,
    options: { resume?: boolean } = {},
  ): Promise<void> {
    if (options.resume && this.tryResume(dictationId, format)) {
      return;
    }
    this.streams.completed.delete(dictationId);
    this.cleanupDictationStream(dictationId);

    const sttProvider = this.resolveStt();
    if (!sttProvider) {
      this.failDictationStream(dictationId, "Dictation STT not configured", false);
      return;
    }

    const transcriptionPrompt =
      process.env.PASEO_DICTATION_TRANSCRIPTION_PROMPT ??
      "Transcribe only what the speaker says. Do not add words. Preserve punctuation and casing. If the audio is silence or non-speech noise, return an empty transcript.";

    let stt: ReturnType<SpeechToTextProvider["createSession"]>;
    try {
      stt = sttProvider.createSession({
        logger: this.logger.child({ dictationId }),
        language: this.language,
        prompt: transcriptionPrompt,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.failDictationStream(dictationId, message, false);
      return;
    }

    const inputRate = this.parseInputRateOrFail(dictationId, format, stt);
    if (inputRate === null) {
      return;
    }

    const decoder = this.createDecoderOrFail(dictationId, format, inputRate, stt);
    if (!decoder) {
      return;
    }
    const debugChunkWriter = createDictationDebugChunkWriter(
      { sessionId: this.sessionId, dictationId },
      this.logger,
    );

    const outputRate = stt.requiredSampleRate;
    const autoCommitBytes =
      this.autoCommitSeconds > 0
        ? Math.max(1, Math.round(this.autoCommitSeconds * outputRate * 2))
        : 0;
    const autoCommitMaxBytes =
      autoCommitBytes > 0
        ? Math.max(autoCommitBytes, Math.round(this.autoCommitMaxSeconds * outputRate * 2))
        : 0;

    let settleReady: (ready: boolean) => void = () => undefined;
    const whenReady = new Promise<boolean>((resolve) => {
      settleReady = resolve;
    });
    this.streams.set(dictationId, {
      whenReady,
      dictationId,
      owner: this,
      parkTimer: null,
      sessionId: this.sessionId,
      inputFormat: format,
      decoder,
      ready: false,
      stt,
      inputRate,
      outputRate,
      resampler:
        inputRate === outputRate
          ? null
          : new Pcm16MonoResampler({
              inputRate,
              outputRate,
            }),
      debugAudioChunks: [],
      debugRecordingPath: null,
      debugChunkWriter,
      receivedChunks: new Map(),
      nextSeqToForward: 0,
      ackSeq: -1,
      autoCommitBytes,
      autoCommitMaxBytes,
      bytesSinceCommit: 0,
      peakSinceCommit: 0,
      trailingQuietBytes: 0,
      committedSegmentIds: [],
      transcriptsBySegmentId: new Map(),
      finalTranscriptSegmentIds: new Set(),
      inFlightCommitCount: 0,
      awaitingFinalCommit: false,
      finishRequested: false,
      finishSealed: false,
      finalSeq: null,
      finalTimeout: null,
    });
    // The iOS sim check reads it (debug) to know a clip recorded offline reached the daemon.
    this.logger.debug({ dictationId, format }, "Dictation stream started");

    stt.on("committed", ({ segmentId, auto }) => {
      const state = this.streams.get(dictationId);
      if (state?.stt !== stt) {
        return;
      }
      if (auto) {
        // The session cut a block on its own; its final transcript follows later.
        state.committedSegmentIds.push(segmentId);
        return;
      }
      if (state.inFlightCommitCount > 0) {
        state.inFlightCommitCount -= 1;
      }
      state.committedSegmentIds.push(segmentId);

      if (state.finishRequested && state.awaitingFinalCommit) {
        state.awaitingFinalCommit = false;
      }

      this.maybeFinalizeDictationStream(dictationId);
    });

    stt.on("transcript", ({ segmentId, transcript, isFinal }) => {
      const state = this.streams.get(dictationId);
      if (state?.stt !== stt) {
        return;
      }
      state.transcriptsBySegmentId.set(segmentId, transcript);
      if (isFinal) {
        state.finalTranscriptSegmentIds.add(segmentId);
      }

      if (state.finishRequested && state.awaitingFinalCommit && isFinal) {
        state.awaitingFinalCommit = false;
      }

      const orderedIds = state.committedSegmentIds.includes(segmentId)
        ? state.committedSegmentIds
        : [...state.committedSegmentIds, segmentId];
      const partialText = orderedIds
        .map((id) => state.transcriptsBySegmentId.get(id) ?? "")
        .join(" ")
        .trim();
      this.emitDictationPartial(dictationId, partialText);

      this.maybeSealDictationStreamFinish(dictationId);
      this.maybeFinalizeDictationStream(dictationId);
    });

    stt.on("error", (err) => {
      const message = err instanceof Error ? err.message : String(err);
      const state = this.streams.get(dictationId);
      if (state?.stt !== stt) return;
      if (state.finishRequested && isBufferTooSmallError(message)) {
        if (state.inFlightCommitCount > 0) {
          state.inFlightCommitCount -= 1;
        }
        if (state.awaitingFinalCommit) {
          state.awaitingFinalCommit = false;
        }
        this.maybeFinalizeDictationStream(dictationId);
        return;
      }
      void this.failAndCleanupDictationStream(dictationId, message, true);
    });

    // Ack now: the client records and sends at once, and its start never waits on a cold STT
    // session (the local model loads in seconds, beyond the client's wait over a slow link).
    // Audio that arrives before the session is ready is held and forwarded once it is.
    this.emitDictationAck(dictationId, -1, options.resume ? false : undefined);

    settleReady(await this.connectDictationStream(dictationId, stt, decoder));
  }

  /** Connect the STT session and the decoder, then forward the audio held meanwhile. */
  private async connectDictationStream(
    dictationId: string,
    stt: StreamingTranscriptionSession,
    decoder: DictationAudioDecoder,
  ): Promise<boolean> {
    try {
      await Promise.all([stt.connect(), decoder.ready]);
    } catch (error) {
      if (this.streams.get(dictationId)?.stt !== stt) return false;
      const message = error instanceof Error ? error.message : String(error);
      this.failDictationStream(dictationId, message, true);
      this.cleanupDictationStream(dictationId);
      return false;
    }
    const started = this.streams.get(dictationId);
    if (started?.stt !== stt) return false;
    started.ready = true;
    if (started.receivedChunks.size > 0) this.forwardReceivedChunks(started);
    return true;
  }

  /**
   * Resume: the client lost its socket but this stream survived (same session within the
   * reconnect grace). Tell it what we already have; it resends only seq > ackSeq. False when
   * there is nothing to resume (fresh start, ack -1 = full replay).
   */
  private tryResumeDictationStream(dictationId: string, format: string): boolean {
    const existing = this.streams.get(dictationId);
    if (!existing || existing.inputFormat !== format) {
      return false;
    }
    // This socket owns the stream from now on (the old one is gone or stale).
    const previousOwner = existing.owner;
    existing.owner = this;
    if (existing.parkTimer) {
      clearTimeout(existing.parkTimer);
      existing.parkTimer = null;
    }
    if (previousOwner && previousOwner !== this && !previousOwner.hasDemand) {
      previousOwner.onIdle?.();
    }
    this.logger.debug(
      { dictationId, ackSeq: existing.ackSeq, buffered: existing.receivedChunks.size },
      "Dictation stream resumed",
    );
    this.emitDictationAck(dictationId, existing.ackSeq, true);
    return true;
  }

  /** A live or parked stream, or one that already sent its transcript. */
  private tryResume(dictationId: string, format: string): boolean {
    return (
      this.tryResumeDictationStream(dictationId, format) ||
      this.tryResumeCompletedDictation(dictationId, format)
    );
  }

  /** Resume of a stream that already finished: everything up to its finalSeq is acknowledged. */
  private tryResumeCompletedDictation(dictationId: string, format: string): boolean {
    const completed = this.getCompletedDictation(dictationId);
    if (!completed || completed.format !== format) {
      return false;
    }
    this.logger.debug({ dictationId }, "Dictation resumed after its transcript was sent");
    this.emitDictationAck(dictationId, completed.finalSeq, true);
    return true;
  }

  private getCompletedDictation(dictationId: string): CompletedDictation | undefined {
    const completed = this.streams.completed.get(dictationId);
    if (completed && completed.expiresAt <= Date.now()) {
      this.streams.completed.delete(dictationId);
      return undefined;
    }
    return completed;
  }

  private rememberCompletedDictation(state: DictationStreamState, text: string): void {
    if (state.finalSeq === null) return;
    const completed = this.streams.completed;
    completed.delete(state.dictationId);
    completed.set(state.dictationId, {
      format: state.inputFormat,
      finalSeq: state.finalSeq,
      text,
      expiresAt: Date.now() + COMPLETED_DICTATION_TTL_MS,
    });
    for (const dictationId of completed.keys()) {
      if (completed.size <= COMPLETED_DICTATION_LIMIT) break;
      completed.delete(dictationId);
    }
  }

  private parseInputRateOrFail(
    dictationId: string,
    format: string,
    stt: StreamingTranscriptionSession,
  ): number | null {
    const inputRate = parsePcmRateFromFormat(format, 16000) ?? 16000;
    if (Number.isFinite(inputRate) && inputRate > 0) {
      return inputRate;
    }
    this.failDictationStream(
      dictationId,
      `Invalid dictation input rate in format: ${format}`,
      false,
    );
    closeQuietly(stt);
    return null;
  }

  private createDecoderOrFail(
    dictationId: string,
    format: string,
    inputRate: number,
    stt: StreamingTranscriptionSession,
  ): DictationAudioDecoder | null {
    try {
      return createDictationAudioDecoder(format, inputRate);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.failDictationStream(dictationId, message, false);
      closeQuietly(stt);
      return null;
    }
  }

  public async handleChunk(params: {
    dictationId: string;
    seq: number;
    audioBase64: string;
    format: string;
  }): Promise<void> {
    const state = this.streams.get(params.dictationId);
    if (!state) {
      const completed = this.getCompletedDictation(params.dictationId);
      if (completed && completed.format === params.format && params.seq <= completed.finalSeq) {
        this.emitDictationAck(params.dictationId, completed.finalSeq);
        return;
      }
      this.failDictationStream(params.dictationId, "Dictation stream not started", true);
      return;
    }

    if (params.format !== state.inputFormat) {
      void this.failAndCleanupDictationStream(
        params.dictationId,
        `Mismatched dictation stream format: ${params.format}`,
        false,
      );
      return;
    }

    if (params.seq < state.nextSeqToForward) {
      this.emitDictationAck(params.dictationId, state.ackSeq);
      return;
    }

    if (!state.receivedChunks.has(params.seq)) {
      state.receivedChunks.set(params.seq, Buffer.from(params.audioBase64, "base64"));
    }

    if (!state.ready) {
      // Held until the STT session is connected; acknowledged now so the client keeps sending.
      let contiguous = state.nextSeqToForward;
      while (state.receivedChunks.has(contiguous)) contiguous += 1;
      this.emitDictationAck(params.dictationId, contiguous - 1);
      return;
    }
    this.forwardReceivedChunks(state);
  }

  /** Decode and hand the in-order received audio to the STT session, then ack it. */
  private forwardReceivedChunks(state: DictationStreamState): void {
    const dictationId = state.dictationId;
    while (state.receivedChunks.has(state.nextSeqToForward)) {
      const seq = state.nextSeqToForward;
      const encoded = state.receivedChunks.get(seq)!;
      state.receivedChunks.delete(seq);

      let pcm16: Buffer;
      try {
        pcm16 = state.decoder.decode(encoded);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        void this.failAndCleanupDictationStream(
          dictationId,
          `Invalid dictation audio at seq ${seq}: ${message}`,
          false,
        );
        return;
      }

      const resampled = state.resampler ? state.resampler.processChunk(pcm16) : pcm16;
      if (resampled.length > 0) {
        state.stt.appendPcm16(resampled);
        state.debugAudioChunks.push(resampled);
        state.bytesSinceCommit += resampled.length;
        state.peakSinceCommit = Math.max(state.peakSinceCommit, pcm16lePeakAbs(resampled));
        this.trackTrailingQuiet(state, resampled);
        try {
          this.maybeAutoCommitDictationSegment(state);
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          void this.failAndCleanupDictationStream(dictationId, message, true);
          return;
        }

        if (state.debugChunkWriter) {
          void state.debugChunkWriter.writeChunk(seq, resampled).catch((err) => {
            this.logger.warn({ dictationId, seq, err }, "Failed to write debug chunk");
          });
        }
      }

      state.nextSeqToForward += 1;
      state.ackSeq = state.nextSeqToForward - 1;
    }

    this.emitDictationAck(dictationId, state.ackSeq);
    this.maybeSealDictationStreamFinish(dictationId);
    this.maybeFinalizeDictationStream(dictationId);
  }

  public async handleFinish(dictationId: string, finalSeq: number): Promise<void> {
    const pending = this.streams.get(dictationId);
    if (pending && !pending.ready) {
      // Still connecting (cold STT): finish once the held audio has gone in.
      const ready = await pending.whenReady;
      // A failed start already told the client; a cancelled or replaced one has nothing to finish.
      if (!ready || this.streams.get(dictationId) !== pending) return;
    }
    const state = this.streams.get(dictationId);
    if (!state) {
      const completed = this.getCompletedDictation(dictationId);
      if (completed?.finalSeq === finalSeq) {
        this.logger.debug({ dictationId }, "Dictation finished again; sending the same transcript");
        this.emit({
          type: "dictation_stream_final",
          payload: { dictationId, text: completed.text },
        });
        return;
      }
      this.streams.completed.delete(dictationId);
      this.failDictationStream(dictationId, "Dictation stream not started", true);
      return;
    }

    state.finishRequested = true;
    state.finalSeq = finalSeq;

    if (
      finalSeq >= 0 &&
      state.ackSeq < 0 &&
      state.nextSeqToForward === 0 &&
      state.receivedChunks.size === 0
    ) {
      this.logger.debug(
        {
          dictationId,
          finalSeq,
          ackSeq: state.ackSeq,
          nextSeqToForward: state.nextSeqToForward,
          receivedChunks: state.receivedChunks.size,
          bytesSinceCommit: state.bytesSinceCommit,
        },
        "Dictation finish: no chunks received (failing fast)",
      );
      this.failDictationStream(
        dictationId,
        `Dictation finished (finalSeq=${finalSeq}) but no audio chunks were received`,
        true,
      );
      this.cleanupDictationStream(dictationId);
      return;
    }

    this.maybeSealDictationStreamFinish(dictationId);
    this.maybeFinalizeDictationStream(dictationId);

    const updatedState = this.streams.get(dictationId);
    if (!updatedState) {
      return;
    }

    const timeoutEstimate = this.estimateFinalizationTimeout(updatedState);
    if (updatedState.finalTimeout) {
      clearTimeout(updatedState.finalTimeout);
    }
    updatedState.finalTimeout = setTimeout(() => {
      void this.failAndCleanupDictationStream(
        dictationId,
        "Timed out waiting for final transcription",
        true,
      );
    }, timeoutEstimate.timeoutMs);

    this.emit({
      type: "dictation_stream_finish_accepted",
      payload: {
        dictationId,
        timeoutMs: timeoutEstimate.timeoutMs,
      },
    });

    this.logger.debug(
      {
        dictationId,
        finalSeq,
        ackSeq: updatedState.ackSeq,
        pendingSegments: timeoutEstimate.pendingSegments,
        pendingAudioSeconds: timeoutEstimate.pendingAudioSeconds,
        missingSeqCount: timeoutEstimate.missingSeqCount,
        timeoutMs: timeoutEstimate.timeoutMs,
      },
      "Accepted dictation finish request with adaptive timeout budget",
    );
  }

  public handleCancel(dictationId: string): void {
    this.streams.completed.delete(dictationId);
    this.cleanupDictationStream(dictationId);
  }

  private emitDictationAck(dictationId: string, ackSeq: number, resumed?: boolean): void {
    this.emit({
      type: "dictation_stream_ack",
      payload: { dictationId, ackSeq, ...(resumed === undefined ? {} : { resumed }) },
    });
  }

  private emitDictationPartial(dictationId: string, text: string): void {
    this.emit({ type: "dictation_stream_partial", payload: { dictationId, text } });
  }

  private async maybePersistDictationStreamAudio(dictationId: string): Promise<string | null> {
    if (!isPaseoDictationDebugEnabled()) {
      return null;
    }

    const state = this.streams.get(dictationId);
    if (!state) {
      return null;
    }
    if (state.debugRecordingPath) {
      return state.debugRecordingPath;
    }
    if (state.debugAudioChunks.length === 0) {
      return null;
    }

    const pcmBuffer = Buffer.concat(state.debugAudioChunks);
    const wavBuffer = convertPCMToWavBuffer(
      pcmBuffer,
      state.outputRate,
      PCM_CHANNELS,
      PCM_BITS_PER_SAMPLE,
    );
    const path = await maybePersistDictationDebugAudio(
      wavBuffer,
      { sessionId: state.sessionId, dictationId: state.dictationId, format: "audio/wav" },
      this.logger,
      state.debugChunkWriter?.folder,
    );
    state.debugRecordingPath = path;
    return path;
  }

  private failDictationStream(dictationId: string, error: string, retryable: boolean): void {
    this.emit({
      type: "dictation_stream_error",
      payload: { dictationId, error, retryable },
    });
  }

  private async failAndCleanupDictationStream(
    dictationId: string,
    error: string,
    retryable: boolean,
  ): Promise<void> {
    const state = this.streams.get(dictationId);
    const debugRecordingPath = await this.maybePersistDictationStreamAudio(dictationId);
    if (!state || this.streams.get(dictationId) !== state) return;
    this.emit({
      type: "dictation_stream_error",
      payload: {
        dictationId,
        error,
        retryable,
        ...(debugRecordingPath ? { debugRecordingPath } : {}),
      },
    });
    if (debugRecordingPath) {
      this.emit({
        type: "activity_log",
        payload: {
          id: uuidv4(),
          timestamp: new Date(),
          type: "system",
          content: `Saved dictation audio: ${debugRecordingPath}`,
          metadata: { recordingPath: debugRecordingPath, dictationId },
        },
      });
    }
    this.cleanupDictationStream(dictationId);
  }

  private cleanupDictationStream(dictationId: string): void {
    const state = this.streams.get(dictationId) ?? null;
    if (!state) {
      return;
    }
    if (state.finalTimeout) {
      clearTimeout(state.finalTimeout);
    }
    if (state.parkTimer) {
      clearTimeout(state.parkTimer);
    }
    const owner = state.owner;
    state.owner = null;
    this.streams.delete(dictationId);
    state.decoder.close();
    try {
      state.stt.close();
    } finally {
      if (owner && !owner.hasDemand) owner.onIdle?.();
    }
  }

  private estimateFinalizationTimeout(state: DictationStreamState): {
    timeoutMs: number;
    pendingSegments: number;
    pendingAudioSeconds: number;
    missingSeqCount: number;
  } {
    const bytesPerSecond = Math.max(1, state.outputRate * PCM_CHANNELS * (PCM_BITS_PER_SAMPLE / 8));
    const pendingCommittedSegments = state.committedSegmentIds.reduce((count, segmentId) => {
      return state.finalTranscriptSegmentIds.has(segmentId) ? count : count + 1;
    }, 0);
    const pendingSegments = pendingCommittedSegments + state.inFlightCommitCount;
    const pendingAudioSeconds = Math.ceil(Math.max(0, state.bytesSinceCommit) / bytesPerSecond);
    const missingSeqCount =
      state.finalSeq === null ? 0 : Math.max(0, state.finalSeq - state.ackSeq);

    const extraMs =
      pendingSegments * DICTATION_FINAL_TIMEOUT_PER_PENDING_SEGMENT_MS +
      pendingAudioSeconds * DICTATION_FINAL_TIMEOUT_PER_PENDING_AUDIO_SECOND_MS +
      missingSeqCount * DICTATION_FINAL_TIMEOUT_PER_MISSING_SEQ_MS;

    const timeoutMs = Math.max(
      this.finalTimeoutMs,
      Math.min(DICTATION_FINAL_TIMEOUT_MAX_MS, this.finalTimeoutMs + extraMs),
    );

    return {
      timeoutMs,
      pendingSegments,
      pendingAudioSeconds,
      missingSeqCount,
    };
  }

  /** Extends or resets the quiet run at the end of the segment, in 10 ms windows. */
  private trackTrailingQuiet(state: DictationStreamState, pcm16: Buffer): void {
    const threshold = Math.max(
      DICTATION_SILENCE_PEAK_THRESHOLD,
      state.peakSinceCommit * DICTATION_QUIET_RELATIVE_PEAK,
    );
    const windowBytes = Math.max(
      2,
      Math.round((state.outputRate * DICTATION_QUIET_WINDOW_MS) / 1000) * 2,
    );
    for (let offset = 0; offset < pcm16.length; offset += windowBytes) {
      const window = pcm16.subarray(offset, Math.min(pcm16.length, offset + windowBytes));
      state.trailingQuietBytes =
        pcm16lePeakAbs(window) < threshold ? state.trailingQuietBytes + window.length : 0;
    }
  }

  private maybeAutoCommitDictationSegment(state: DictationStreamState): void {
    if (state.finishRequested || state.stt.managesSegments) {
      return;
    }
    if (state.autoCommitBytes <= 0 || state.bytesSinceCommit < state.autoCommitBytes) {
      return;
    }
    if (state.peakSinceCommit < DICTATION_SILENCE_PEAK_THRESHOLD) {
      state.stt.clear();
      state.bytesSinceCommit = 0;
      state.peakSinceCommit = 0;
      state.trailingQuietBytes = 0;
      return;
    }
    const quietBytesNeeded = Math.round((state.outputRate * 2 * this.commitQuietMs) / 1000);
    const inPause = state.trailingQuietBytes >= quietBytesNeeded;
    if (!inPause && state.bytesSinceCommit < state.autoCommitMaxBytes) {
      return;
    }

    this.requestDictationCommit(state);
  }

  private requestDictationCommit(state: DictationStreamState): void {
    state.bytesSinceCommit = 0;
    state.peakSinceCommit = 0;
    state.trailingQuietBytes = 0;
    state.inFlightCommitCount += 1;
    try {
      state.stt.commit();
    } catch (error) {
      state.inFlightCommitCount -= 1;
      throw error;
    }
  }

  private maybeSealDictationStreamFinish(dictationId: string): void {
    const state = this.streams.get(dictationId);
    if (!state) {
      return;
    }
    if (!state.finishRequested || state.finalSeq === null) {
      return;
    }
    if (state.ackSeq < state.finalSeq) {
      return;
    }
    if (state.finishSealed) {
      return;
    }

    if (state.bytesSinceCommit > 0) {
      if (state.peakSinceCommit < DICTATION_SILENCE_PEAK_THRESHOLD) {
        this.logger.debug(
          {
            dictationId,
            bytesSinceCommit: state.bytesSinceCommit,
            peakSinceCommit: state.peakSinceCommit,
          },
          "Dictation finish: clearing silence-only tail (skip final commit)",
        );
        state.stt.clear();
        state.bytesSinceCommit = 0;
        state.peakSinceCommit = 0;
        state.trailingQuietBytes = 0;
        state.awaitingFinalCommit = false;
      } else {
        state.awaitingFinalCommit = true;
        try {
          this.requestDictationCommit(state);
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          void this.failAndCleanupDictationStream(dictationId, message, true);
          return;
        }
      }
    } else {
      state.awaitingFinalCommit = false;
    }

    state.finishSealed = true;
  }

  private dropUncommittedNonFinalTranscripts(state: DictationStreamState): number {
    const committedSet = new Set(state.committedSegmentIds);
    let droppedCount = 0;
    for (const segmentId of state.transcriptsBySegmentId.keys()) {
      if (committedSet.has(segmentId)) {
        continue;
      }
      if (state.finalTranscriptSegmentIds.has(segmentId)) {
        continue;
      }
      state.transcriptsBySegmentId.delete(segmentId);
      droppedCount += 1;
    }
    return droppedCount;
  }

  private maybeFinalizeDictationStream(dictationId: string): void {
    const state = this.streams.get(dictationId);
    if (!state) {
      return;
    }

    if (!state.finishRequested || state.finalSeq === null) {
      return;
    }
    if (state.ackSeq < state.finalSeq) {
      return;
    }
    if (state.awaitingFinalCommit) {
      return;
    }
    if (state.inFlightCommitCount > 0) {
      return;
    }

    const droppedSegments = this.dropUncommittedNonFinalTranscripts(state);
    if (droppedSegments > 0) {
      this.logger.debug(
        { dictationId, droppedSegments },
        "Dropped abandoned non-final dictation transcript segments before finalization",
      );
    }

    const committedSet = new Set(state.committedSegmentIds);
    const orderedSegmentIds: string[] = [...state.committedSegmentIds];
    for (const segmentId of state.transcriptsBySegmentId.keys()) {
      if (!committedSet.has(segmentId)) {
        orderedSegmentIds.push(segmentId);
      }
    }

    if (orderedSegmentIds.length === 0) {
      void (async () => {
        const debugRecordingPath = await this.maybePersistDictationStreamAudio(dictationId);
        if (this.streams.get(dictationId) !== state) return;
        this.rememberCompletedDictation(state, "");
        this.emit({
          type: "dictation_stream_final",
          payload: {
            dictationId,
            text: "",
            ...(debugRecordingPath ? { debugRecordingPath } : {}),
          },
        });
        if (debugRecordingPath) {
          this.emit({
            type: "activity_log",
            payload: {
              id: uuidv4(),
              timestamp: new Date(),
              type: "system",
              content: `Saved dictation audio: ${debugRecordingPath}`,
              metadata: { recordingPath: debugRecordingPath, dictationId },
            },
          });
        }
        this.cleanupDictationStream(dictationId);
      })();
      return;
    }

    const allTranscriptsReady = orderedSegmentIds.every((segmentId) =>
      state.finalTranscriptSegmentIds.has(segmentId),
    );
    if (!allTranscriptsReady) {
      return;
    }

    const orderedText = orderedSegmentIds
      .map((segmentId) => state.transcriptsBySegmentId.get(segmentId) ?? "")
      .join(" ")
      .trim();

    void (async () => {
      const debugRecordingPath = await this.maybePersistDictationStreamAudio(dictationId);
      if (this.streams.get(dictationId) !== state) return;
      this.rememberCompletedDictation(state, orderedText);
      this.emit({
        type: "dictation_stream_final",
        payload: {
          dictationId,
          text: orderedText,
          ...(debugRecordingPath ? { debugRecordingPath } : {}),
        },
      });
      if (debugRecordingPath) {
        this.emit({
          type: "activity_log",
          payload: {
            id: uuidv4(),
            timestamp: new Date(),
            type: "system",
            content: `Saved dictation audio: ${debugRecordingPath}`,
            metadata: { recordingPath: debugRecordingPath, dictationId },
          },
        });
      }
      this.cleanupDictationStream(dictationId);
    })();
  }
}

function closeQuietly(stt: StreamingTranscriptionSession): void {
  try {
    stt.close();
  } catch {
    // no-op
  }
}

function isBufferTooSmallError(message: string): boolean {
  return /buffer too small/i.test(message);
}
