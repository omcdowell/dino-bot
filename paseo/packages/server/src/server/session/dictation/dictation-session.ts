import type pino from "pino";
import type { SessionInboundMessage, SessionOutboundMessage } from "../../messages.js";
import type { SpeechToTextProvider } from "../../speech/speech-provider.js";
import {
  DictationStreamManager,
  type DictationStreamOutboundMessage,
  type DictationStreamRegistry,
} from "../../dictation/dictation-stream-manager.js";
import type { Resolvable } from "../../speech/provider-resolver.js";
import type { SpeechReadinessSnapshot, SpeechReadinessState } from "../../speech/speech-runtime.js";

export interface DictationSessionOptions {
  emit(msg: SessionOutboundMessage): void;
  logger: pino.Logger;
  sessionId: string;
  onIdle?: () => void;
  dictation?: {
    finalTimeoutMs?: number;
    stt?: Resolvable<SpeechToTextProvider | null>;
    sttLanguage?: string;
    getSpeechReadiness?: () => SpeechReadinessSnapshot;
    /** Session-wide, so a dictation stream survives its socket and can be resumed. */
    streams?: DictationStreamRegistry;
    /** How long a stream stays resumable after its socket left (default 90 s; 0 = close). */
    resumeGraceMs?: number;
  };
}

/** Owns the dictation streams of one socket of a client session. */
export class DictationSession {
  private readonly emitToHost: (msg: SessionOutboundMessage) => void;
  private readonly getSpeechReadiness?: () => SpeechReadinessSnapshot;
  private readonly dictationStreamManager: DictationStreamManager;
  private closed = false;

  constructor(options: DictationSessionOptions) {
    const { dictation } = options;
    this.emitToHost = options.emit;
    this.getSpeechReadiness = dictation?.getSpeechReadiness;
    this.dictationStreamManager = new DictationStreamManager({
      logger: options.logger,
      sessionId: options.sessionId,
      emit: (msg) => this.handleDictationManagerMessage(msg),
      stt: dictation?.stt ?? null,
      language: dictation?.sttLanguage,
      finalTimeoutMs: dictation?.finalTimeoutMs,
      onIdle: options.onIdle,
      streams: dictation?.streams,
      resumeGraceMs: dictation?.resumeGraceMs,
    });
  }

  get hasDemand(): boolean {
    return this.dictationStreamManager.hasDemand;
  }

  handleDictationChunk(params: {
    dictationId: string;
    seq: number;
    audioBase64: string;
    format: string;
  }): Promise<void> {
    return this.dictationStreamManager.handleChunk(params);
  }

  handleDictationFinish(dictationId: string, finalSeq: number): Promise<void> {
    return this.dictationStreamManager.handleFinish(dictationId, finalSeq);
  }

  handleDictationCancel(dictationId: string): void {
    this.dictationStreamManager.handleCancel(dictationId);
  }

  async handleDictationStreamStart(
    msg: Extract<SessionInboundMessage, { type: "dictation_stream_start" }>,
  ): Promise<void> {
    const unavailable = this.resolveUnavailableState();
    if (unavailable) {
      this.emit({
        type: "dictation_stream_error",
        payload: {
          dictationId: msg.dictationId,
          error: unavailable.message,
          retryable: unavailable.retryable,
          reasonCode: unavailable.reasonCode,
          missingModelIds: [...unavailable.missingModelIds],
        },
      });
      return;
    }
    await this.dictationStreamManager.handleStart(msg.dictationId, msg.format, {
      resume: msg.resume === true,
    });
  }

  private resolveUnavailableState(): SpeechReadinessState | null {
    const readiness = this.getSpeechReadiness?.();
    if (!readiness) {
      return null;
    }
    if (!readiness.dictation.enabled) {
      return readiness.dictation;
    }
    if (!readiness.voiceFeature.available) {
      return readiness.voiceFeature;
    }
    if (!readiness.dictation.available) {
      return readiness.dictation;
    }
    return null;
  }

  private handleDictationManagerMessage(msg: DictationStreamOutboundMessage): void {
    this.emit(msg as unknown as SessionOutboundMessage);
  }

  private emit(msg: SessionOutboundMessage): void {
    if (this.closed) return;
    this.emitToHost(msg);
  }

  /** Stop input synchronously, including a source disconnected during bootstrap. */
  cancel(): void {
    if (this.closed) return;
    this.closed = true;
    this.dictationStreamManager.cleanupAll();
  }
}
