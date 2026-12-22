import type { SessionInboundMessage, SessionOutboundMessage } from "../../messages.js";
import type { OwnedOperation, SessionDelivery } from "../owned-subscriptions/index.js";
import { DictationSession, type DictationSessionOptions } from "./dictation-session.js";
import { createDictationStreamRegistry } from "../../dictation/dictation-stream-manager.js";

type DictationMessage = Extract<
  SessionInboundMessage,
  {
    type:
      | "dictation_stream_start"
      | "dictation_stream_chunk"
      | "dictation_stream_finish"
      | "dictation_stream_cancel";
  }
>;

export type DictationSessionsOptions = Omit<DictationSessionOptions, "emit" | "onIdle">;

interface ActiveDictationSource {
  dictation: DictationSession;
  owner: OwnedOperation;
  pending: Set<Promise<void>>;
  closing: boolean;
}

/** Dictation streams belong to their requesting socket, including finalization. */
export class DictationSessions {
  private readonly sources = new Map<object, ActiveDictationSource>();
  // One per client session: a dictation stream outlives the socket that started it, so the
  // next socket of the same session can resume it (dictation_stream_start.resume).
  private readonly dictationStreams = createDictationStreamRegistry();

  constructor(
    private readonly options: DictationSessionsOptions,
    private readonly delivery: SessionDelivery,
    private readonly demandChanged: () => void,
  ) {}

  get hasDemand(): boolean {
    return [...this.sources.values()].some((source) => !source.closing);
  }

  handleMessage(message: DictationMessage): Promise<void> {
    const source = this.delivery.currentSource;
    if (!source) throw new Error("Dictation request has no source");
    const existing = this.sources.get(source);
    if (existing?.closing) return existing.owner.release().then(() => this.handleMessage(message));
    const active = existing ?? this.startSource(source);
    const pending = Promise.resolve().then(() => {
      return active.closing ? undefined : this.dispatch(active.dictation, message);
    });
    active.pending.add(pending);
    const finished = () => {
      active.pending.delete(pending);
      this.releaseIdle(active);
      return undefined;
    };
    void pending.then(finished, finished);
    return pending;
  }

  private startSource(source: object): ActiveDictationSource {
    const owner = this.delivery.operation(isDictationOutput, async () => {
      active.closing = true;
      this.demandChanged();
      try {
        active.dictation.cancel();
      } finally {
        await Promise.allSettled(active.pending);
      }
      if (this.sources.get(source) === active) this.sources.delete(source);
    });
    const active: ActiveDictationSource = {
      owner,
      pending: new Set(),
      closing: false,
      dictation: new DictationSession({
        ...this.options,
        dictation: { ...this.options.dictation, streams: this.dictationStreams },
        emit: (message) => owner.emit(message),
        onIdle: () => this.releaseIdle(active),
      }),
    };
    this.sources.set(source, active);
    this.demandChanged();
    return active;
  }

  private releaseIdle(source: ActiveDictationSource): void {
    if (source.closing || source.pending.size > 0 || source.dictation.hasDemand) return;
    void source.owner
      .release()
      .catch((error) =>
        this.options.logger.error({ err: error }, "Failed to release dictation source"),
      );
  }

  private async dispatch(dictation: DictationSession, message: DictationMessage): Promise<void> {
    switch (message.type) {
      case "dictation_stream_start":
        return dictation.handleDictationStreamStart(message);
      case "dictation_stream_chunk":
        return dictation.handleDictationChunk({
          dictationId: message.dictationId,
          seq: message.seq,
          audioBase64: message.audio,
          format: message.format,
        });
      case "dictation_stream_finish":
        return dictation.handleDictationFinish(message.dictationId, message.finalSeq);
      case "dictation_stream_cancel":
        return dictation.handleDictationCancel(message.dictationId);
    }
  }
}

function isDictationOutput(message: SessionOutboundMessage): boolean {
  switch (message.type) {
    case "dictation_stream_ack":
    case "dictation_stream_partial":
    case "dictation_stream_final":
    case "dictation_stream_error":
    case "dictation_stream_finish_accepted":
      return true;
    default:
      return false;
  }
}
