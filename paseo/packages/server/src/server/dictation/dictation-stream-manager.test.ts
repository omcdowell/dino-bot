import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import { EventEmitter } from "node:events";
import pino from "pino";

import { DictationStreamManager } from "./dictation-stream-manager.js";
import { PersistedConfigSchema } from "../persisted-config.js";
import { resolveSpeechConfig } from "../speech/speech-config-resolver.js";
import type {
  SpeechToTextProvider,
  StreamingTranscriptionSession,
} from "../speech/speech-provider.js";

class FakeRealtimeSession extends EventEmitter implements StreamingTranscriptionSession {
  connected = false;
  appended: Buffer[] = [];
  commitCalls = 0;
  clearCalls = 0;
  closed = false;
  requiredSampleRate = 24000;

  async connect(): Promise<void> {
    this.connected = true;
  }

  appendPcm16(pcm16le: Buffer): void {
    this.appended.push(pcm16le);
  }

  commit(): void {
    this.commitCalls += 1;
  }

  clear(): void {
    this.clearCalls += 1;
  }

  close(): void {
    this.closed = true;
  }

  emitCommitted(segmentId: string): void {
    this.emit("committed", { segmentId, previousSegmentId: null });
  }

  emitTranscript(segmentId: string, transcript: string, isFinal: boolean): void {
    this.emit("transcript", { segmentId, transcript, isFinal });
  }

  emitError(message: string): void {
    this.emit("error", new Error(message));
  }
}

class FakeSttProvider implements SpeechToTextProvider {
  public readonly id = "fake";
  public lastLanguage?: string;
  constructor(private readonly session: FakeRealtimeSession) {}
  createSession(
    params: Parameters<SpeechToTextProvider["createSession"]>[0],
  ): StreamingTranscriptionSession {
    this.lastLanguage = params.language;
    return this.session;
  }
}

const buildPcmBase64 = (sampleValue: number, sampleCount: number): string => {
  const samples = new Int16Array(sampleCount);
  samples.fill(sampleValue);
  return Buffer.from(samples.buffer).toString("base64");
};

const tick = async (): Promise<void> => {
  await Promise.resolve();
  await Promise.resolve();
};

describe("DictationStreamManager (finish buffer-too-small tolerance)", () => {
  const env = {
    dictationDebug: process.env.PASEO_DICTATION_DEBUG,
  };

  beforeEach(() => {
    vi.useFakeTimers();
    process.env.PASEO_DICTATION_DEBUG = "false";
  });

  afterEach(() => {
    vi.useRealTimers();
    process.env.PASEO_DICTATION_DEBUG = env.dictationDebug;
  });

  it("treats buffer-too-small as benign and finalizes with existing transcripts", async () => {
    const session = new FakeRealtimeSession();
    const emitted: Array<{ type: string; payload: unknown }> = [];
    const manager = new DictationStreamManager({
      logger: pino({ level: "silent" }),
      emit: (msg) => emitted.push(msg),
      sessionId: "s1",
      stt: new FakeSttProvider(session),
      finalTimeoutMs: 5000,
    });

    await manager.handleStart("d1", "audio/pcm;rate=24000;bits=16");
    await manager.handleChunk({
      dictationId: "d1",
      seq: 0,
      audioBase64: buildPcmBase64(2000, 2400),
      format: "audio/pcm;rate=24000;bits=16",
    });

    session.emitTranscript("seg-1", "hello world", true);

    await manager.handleFinish("d1", 0);
    await tick();

    session.emitError(
      "Error committing input audio buffer: buffer too small. Expected at least 100ms of audio, but buffer only has 0.00ms of audio.",
    );
    await tick();

    const final = emitted.find((msg) => msg.type === "dictation_stream_final");
    const error = emitted.find((msg) => msg.type === "dictation_stream_error");
    expect(error).toBeUndefined();
    expect((final?.payload as { text?: string } | undefined)?.text).toBe("hello world");
    expect(session.closed).toBe(true);
  });
});

describe("DictationStreamManager (provider-agnostic provider)", () => {
  function resolveDictationLanguage(params: {
    env?: NodeJS.ProcessEnv;
    persisted?: unknown;
  }): string {
    const result = resolveSpeechConfig({
      paseoHome: "/tmp/paseo-home",
      env: params.env ?? ({} as NodeJS.ProcessEnv),
      persisted: PersistedConfigSchema.parse(params.persisted ?? {}),
    });
    return result.speech.sttLanguages.dictation;
  }

  async function startWithResolvedDictationLanguage(params: {
    env?: NodeJS.ProcessEnv;
    persisted?: unknown;
  }): Promise<FakeSttProvider> {
    const session = new FakeRealtimeSession();
    const sttProvider = new FakeSttProvider(session);
    const manager = new DictationStreamManager({
      logger: pino({ level: "silent" }),
      emit: () => {},
      sessionId: "s1",
      stt: sttProvider,
      language: resolveDictationLanguage(params),
    });

    await manager.handleStart("d-lang", "audio/pcm;rate=24000;bits=16");
    return sttProvider;
  }

  it("defaults to English when dictation language config is unset", async () => {
    const sttProvider = await startWithResolvedDictationLanguage({});

    expect(sttProvider.lastLanguage).toBe("en");
  });

  it("uses PASEO_DICTATION_LANGUAGE when set", async () => {
    const sttProvider = await startWithResolvedDictationLanguage({
      env: {
        PASEO_DICTATION_LANGUAGE: "pt",
      } as NodeJS.ProcessEnv,
    });

    expect(sttProvider.lastLanguage).toBe("pt");
  });

  it("treats empty PASEO_DICTATION_LANGUAGE as unset", async () => {
    const sttProvider = await startWithResolvedDictationLanguage({
      env: {
        PASEO_DICTATION_LANGUAGE: "  ",
      } as NodeJS.ProcessEnv,
    });

    expect(sttProvider.lastLanguage).toBe("en");
  });

  it("uses settings dictation STT language when env var is unset", async () => {
    const sttProvider = await startWithResolvedDictationLanguage({
      persisted: {
        features: {
          dictation: {
            stt: {
              language: "fr",
            },
          },
        },
      },
    });

    expect(sttProvider.lastLanguage).toBe("fr");
  });

  it("uses env dictation language over settings dictation STT language", async () => {
    const sttProvider = await startWithResolvedDictationLanguage({
      env: {
        PASEO_DICTATION_LANGUAGE: "pt",
      } as NodeJS.ProcessEnv,
      persisted: {
        features: {
          dictation: {
            stt: {
              language: "fr",
            },
          },
        },
      },
    });

    expect(sttProvider.lastLanguage).toBe("pt");
  });

  it("does not require OPENAI_API_KEY", async () => {
    const original = process.env.OPENAI_API_KEY;
    delete process.env.OPENAI_API_KEY;

    try {
      const session = new FakeRealtimeSession();
      const emitted: Array<{ type: string; payload: unknown }> = [];
      const manager = new DictationStreamManager({
        logger: pino({ level: "silent" }),
        emit: (msg) => emitted.push(msg),
        sessionId: "s1",
        stt: new FakeSttProvider(session),
      });

      await manager.handleStart("d-local", "audio/pcm;rate=16000;bits=16");

      expect(session.connected).toBe(true);
      expect(emitted.find((msg) => msg.type === "dictation_stream_error")).toBeUndefined();
    } finally {
      if (original !== undefined) {
        process.env.OPENAI_API_KEY = original;
      } else {
        delete process.env.OPENAI_API_KEY;
      }
    }
  });

  it("auto-commits while streaming and assembles final transcript in segment order", async () => {
    const originalDebug = process.env.PASEO_DICTATION_DEBUG;
    process.env.PASEO_DICTATION_DEBUG = "false";

    try {
      const session = new FakeRealtimeSession();
      const emitted: Array<{ type: string; payload: unknown }> = [];
      const manager = new DictationStreamManager({
        logger: pino({ level: "silent" }),
        emit: (msg) => emitted.push(msg),
        sessionId: "s1",
        stt: new FakeSttProvider(session),
        autoCommitSeconds: 1,
        autoCommitMaxSeconds: 1,
      });

      await manager.handleStart("d-segmented", "audio/pcm;rate=24000;bits=16");

      await manager.handleChunk({
        dictationId: "d-segmented",
        seq: 0,
        audioBase64: buildPcmBase64(2000, 24000),
        format: "audio/pcm;rate=24000;bits=16",
      });
      expect(session.commitCalls).toBe(1);

      session.emitCommitted("seg-1");
      session.emitTranscript("seg-1", "hello", true);

      await manager.handleChunk({
        dictationId: "d-segmented",
        seq: 1,
        audioBase64: buildPcmBase64(2000, 12000),
        format: "audio/pcm;rate=24000;bits=16",
      });

      await manager.handleFinish("d-segmented", 1);
      expect(session.commitCalls).toBe(2);

      session.emitCommitted("seg-2");
      session.emitTranscript("seg-2", "world", true);
      await tick();

      const final = emitted.find((msg) => msg.type === "dictation_stream_final");
      expect((final?.payload as { text?: string } | undefined)?.text).toBe("hello world");
    } finally {
      if (originalDebug === undefined) {
        delete process.env.PASEO_DICTATION_DEBUG;
      } else {
        process.env.PASEO_DICTATION_DEBUG = originalDebug;
      }
    }
  });

  it("waits for an in-flight auto-commit before finalizing", async () => {
    const session = new FakeRealtimeSession();
    const emitted: Array<{ type: string; payload: unknown }> = [];
    const manager = new DictationStreamManager({
      logger: pino({ level: "silent" }),
      emit: (message) => emitted.push(message),
      sessionId: "s1",
      stt: new FakeSttProvider(session),
      autoCommitSeconds: 1,
      autoCommitMaxSeconds: 1,
    });

    await manager.handleStart("d-delayed-auto-commit", "audio/pcm;rate=24000;bits=16");
    await manager.handleChunk({
      dictationId: "d-delayed-auto-commit",
      seq: 0,
      audioBase64: buildPcmBase64(2000, 24000),
      format: "audio/pcm;rate=24000;bits=16",
    });
    expect(session.commitCalls).toBe(1);

    await manager.handleFinish("d-delayed-auto-commit", 0);
    await tick();

    expect(emitted.find((message) => message.type === "dictation_stream_final")).toBeUndefined();
    expect(session.closed).toBe(false);

    session.emitCommitted("seg-tail");
    session.emitTranscript("seg-tail", "the final words", true);
    await tick();

    const final = emitted.find((message) => message.type === "dictation_stream_final");
    expect((final?.payload as { text?: string } | undefined)?.text).toBe("the final words");
    expect(session.closed).toBe(true);
  });

  it("commits tail audio appended while an auto-commit is in flight", async () => {
    const session = new FakeRealtimeSession();
    const emitted: Array<{ type: string; payload: unknown }> = [];
    const manager = new DictationStreamManager({
      logger: pino({ level: "silent" }),
      emit: (message) => emitted.push(message),
      sessionId: "s1",
      stt: new FakeSttProvider(session),
      autoCommitSeconds: 1,
      autoCommitMaxSeconds: 1,
    });

    await manager.handleStart("d-tail-during-commit", "audio/pcm;rate=24000;bits=16");
    await manager.handleChunk({
      dictationId: "d-tail-during-commit",
      seq: 0,
      audioBase64: buildPcmBase64(2000, 24000),
      format: "audio/pcm;rate=24000;bits=16",
    });
    await manager.handleChunk({
      dictationId: "d-tail-during-commit",
      seq: 1,
      audioBase64: buildPcmBase64(2000, 2400),
      format: "audio/pcm;rate=24000;bits=16",
    });

    session.emitCommitted("seg-first");
    session.emitTranscript("seg-first", "the beginning", true);
    await manager.handleFinish("d-tail-during-commit", 1);

    expect(session.commitCalls).toBe(2);

    session.emitCommitted("seg-tail");
    session.emitTranscript("seg-tail", "the final words", true);
    await tick();

    const final = emitted.find((message) => message.type === "dictation_stream_final");
    expect((final?.payload as { text?: string } | undefined)?.text).toBe(
      "the beginning the final words",
    );
  });

  it("does not wait for an abandoned partial after clearing mid-stream silence", async () => {
    const session = new FakeRealtimeSession();
    const emitted: Array<{ type: string; payload: unknown }> = [];
    const manager = new DictationStreamManager({
      logger: pino({ level: "silent" }),
      emit: (message) => emitted.push(message),
      sessionId: "s1",
      stt: new FakeSttProvider(session),
      autoCommitSeconds: 1,
      autoCommitMaxSeconds: 1,
    });

    await manager.handleStart("d-cleared-partial", "audio/pcm;rate=24000;bits=16");
    await manager.handleChunk({
      dictationId: "d-cleared-partial",
      seq: 0,
      audioBase64: buildPcmBase64(2000, 24000),
      format: "audio/pcm;rate=24000;bits=16",
    });
    session.emitCommitted("seg-first");
    session.emitTranscript("seg-first", "the beginning", true);

    session.emitTranscript("seg-abandoned", "quiet partial", false);
    await manager.handleChunk({
      dictationId: "d-cleared-partial",
      seq: 1,
      audioBase64: buildPcmBase64(0, 24000),
      format: "audio/pcm;rate=24000;bits=16",
    });
    expect(session.clearCalls).toBe(1);

    await manager.handleChunk({
      dictationId: "d-cleared-partial",
      seq: 2,
      audioBase64: buildPcmBase64(2000, 2400),
      format: "audio/pcm;rate=24000;bits=16",
    });
    await manager.handleFinish("d-cleared-partial", 2);
    session.emitCommitted("seg-final");
    session.emitTranscript("seg-final", "the final words", true);
    await tick();

    const final = emitted.find((message) => message.type === "dictation_stream_final");
    expect((final?.payload as { text?: string } | undefined)?.text).toBe(
      "the beginning the final words",
    );
    expect(session.closed).toBe(true);
  });

  it("adapts finish timeout based on pending committed segments", async () => {
    const session = new FakeRealtimeSession();
    const emitted: Array<{ type: string; payload: unknown }> = [];
    const manager = new DictationStreamManager({
      logger: pino({ level: "silent" }),
      emit: (msg) => emitted.push(msg),
      sessionId: "s1",
      stt: new FakeSttProvider(session),
      finalTimeoutMs: 5000,
    });

    await manager.handleStart("d-timeout", "audio/pcm;rate=24000;bits=16");
    await manager.handleChunk({
      dictationId: "d-timeout",
      seq: 0,
      audioBase64: buildPcmBase64(2000, 2400),
      format: "audio/pcm;rate=24000;bits=16",
    });

    // Simulate a committed segment whose final transcript is still pending.
    session.emitCommitted("seg-pending");

    await manager.handleFinish("d-timeout", 0);

    const finishAccepted = emitted.find((msg) => msg.type === "dictation_stream_finish_accepted");
    expect(finishAccepted).toBeDefined();
    expect(
      (finishAccepted?.payload as { timeoutMs?: number } | undefined)?.timeoutMs,
    ).toBeGreaterThan(5000);
  });

  it("does not extend the finish timeout for abandoned non-final transcripts", async () => {
    const session = new FakeRealtimeSession();
    const emitted: Array<{ type: string; payload: unknown }> = [];
    const manager = new DictationStreamManager({
      logger: pino({ level: "silent" }),
      emit: (msg) => emitted.push(msg),
      sessionId: "s1",
      stt: new FakeSttProvider(session),
      finalTimeoutMs: 5000,
    });

    await manager.handleStart("d-uncommitted-timeout", "audio/pcm;rate=24000;bits=16");
    await manager.handleChunk({
      dictationId: "d-uncommitted-timeout",
      seq: 0,
      audioBase64: buildPcmBase64(2000, 2400),
      format: "audio/pcm;rate=24000;bits=16",
    });

    session.emitCommitted("seg-1");
    session.emitTranscript("seg-1", "hello", true);
    session.emitTranscript("seg-dangling", "hel", false);

    await manager.handleFinish("d-uncommitted-timeout", 0);

    const finishAccepted = emitted.find((msg) => msg.type === "dictation_stream_finish_accepted");
    expect(finishAccepted).toBeDefined();
    expect((finishAccepted?.payload as { timeoutMs?: number } | undefined)?.timeoutMs).toBe(20_000);
  });

  it("drops dangling uncommitted non-final transcripts when finishing after silence tail clear", async () => {
    vi.useFakeTimers();
    const previousDebug = process.env.PASEO_DICTATION_DEBUG;
    process.env.PASEO_DICTATION_DEBUG = "false";
    try {
      const session = new FakeRealtimeSession();
      const emitted: Array<{ type: string; payload: unknown }> = [];
      const manager = new DictationStreamManager({
        logger: pino({ level: "silent" }),
        emit: (msg) => emitted.push(msg),
        sessionId: "s1",
        stt: new FakeSttProvider(session),
        finalTimeoutMs: 5000,
        autoCommitSeconds: 1,
        autoCommitMaxSeconds: 1,
      });

      await manager.handleStart("d-clear-tail", "audio/pcm;rate=24000;bits=16");
      await manager.handleChunk({
        dictationId: "d-clear-tail",
        seq: 0,
        audioBase64: buildPcmBase64(2000, 24000),
        format: "audio/pcm;rate=24000;bits=16",
      });

      session.emitCommitted("seg-1");
      session.emitTranscript("seg-1", "hello", true);

      await manager.handleChunk({
        dictationId: "d-clear-tail",
        seq: 1,
        audioBase64: buildPcmBase64(0, 2400),
        format: "audio/pcm;rate=24000;bits=16",
      });
      session.emitTranscript("seg-dangling", "", false);

      await manager.handleFinish("d-clear-tail", 1);
      await tick();
      await vi.advanceTimersByTimeAsync(5_100);
      await tick();

      const final = emitted.find((msg) => msg.type === "dictation_stream_final");
      const error = emitted.find((msg) => msg.type === "dictation_stream_error");
      expect(session.clearCalls).toBeGreaterThan(0);
      expect(error).toBeUndefined();
      expect((final?.payload as { text?: string } | undefined)?.text).toBe("hello");
    } finally {
      process.env.PASEO_DICTATION_DEBUG = previousDebug;
      vi.useRealTimers();
    }
  });
});

describe("DictationStreamManager (pause-aligned auto-commit)", () => {
  const FORMAT = "audio/pcm;rate=24000;bits=16";
  const ms = (n: number) => (24000 * n) / 1000;

  async function setup(options: { autoCommitMaxSeconds?: number } = {}) {
    const session = new FakeRealtimeSession();
    const manager = new DictationStreamManager({
      logger: pino({ level: "silent" }),
      emit: () => undefined,
      sessionId: "s1",
      stt: new FakeSttProvider(session),
      autoCommitSeconds: 1,
      commitQuietMs: 150,
      ...options,
    });
    await manager.handleStart("d", FORMAT);
    let seq = 0;
    const send = (sample: number, durationMs: number) =>
      manager.handleChunk({
        dictationId: "d",
        seq: seq++,
        audioBase64: buildPcmBase64(sample, ms(durationMs)),
        format: FORMAT,
      });
    return { session, send };
  }

  it("does not cut speech at the soft limit while the speaker keeps talking", async () => {
    const { session, send } = await setup({ autoCommitMaxSeconds: 3 });
    for (let i = 0; i < 15; i += 1) await send(4000, 100);
    expect(session.commitCalls).toBe(0);
  });

  it("commits at the first pause past the soft limit", async () => {
    const { session, send } = await setup({ autoCommitMaxSeconds: 3 });
    for (let i = 0; i < 12; i += 1) await send(4000, 100);
    await send(100, 100);
    expect(session.commitCalls).toBe(0);
    await send(100, 100);
    expect(session.commitCalls).toBe(1);
  });

  it("treats audio far below the segment peak as a pause even above the silence floor", async () => {
    const { session, send } = await setup({ autoCommitMaxSeconds: 3 });
    for (let i = 0; i < 12; i += 1) await send(8000, 100);
    await send(600, 200);
    expect(session.commitCalls).toBe(1);
  });

  it("ignores pauses before the soft limit", async () => {
    const { session, send } = await setup({ autoCommitMaxSeconds: 3 });
    await send(4000, 400);
    await send(0, 300);
    await send(4000, 400);
    expect(session.commitCalls).toBe(0);
  });

  it("cuts at the hard limit when there is no pause", async () => {
    const { session, send } = await setup({ autoCommitMaxSeconds: 2 });
    for (let i = 0; i < 19; i += 1) await send(4000, 100);
    expect(session.commitCalls).toBe(0);
    await send(4000, 100);
    expect(session.commitCalls).toBe(1);
  });

  it("defaults the hard limit to twice the soft limit", async () => {
    const { session, send } = await setup();
    for (let i = 0; i < 19; i += 1) await send(4000, 100);
    expect(session.commitCalls).toBe(0);
    await send(4000, 100);
    expect(session.commitCalls).toBe(1);
  });
});

describe("DictationStreamManager (session cuts its own blocks)", () => {
  const FORMAT = "audio/pcm;rate=24000;bits=16";
  const ms = (n: number) => (24000 * n) / 1000;

  class BlockSession extends FakeRealtimeSession {
    readonly managesSegments = true;
    emitAutoCommitted(segmentId: string): void {
      this.emit("committed", { segmentId, previousSegmentId: null, auto: true });
    }
  }

  async function setup() {
    const session = new BlockSession();
    const emitted: Array<{ type: string; payload: { text?: string } }> = [];
    const manager = new DictationStreamManager({
      logger: pino({ level: "silent" }),
      emit: (msg) => emitted.push(msg as never),
      sessionId: "s1",
      stt: new FakeSttProvider(session),
      autoCommitSeconds: 1,
      commitQuietMs: 150,
    });
    await manager.handleStart("d", FORMAT);
    let seq = 0;
    const send = (sample: number, durationMs: number) =>
      manager.handleChunk({
        dictationId: "d",
        seq: seq++,
        audioBase64: buildPcmBase64(sample, ms(durationMs)),
        format: FORMAT,
      });
    return { session, manager, emitted, send, lastSeq: () => seq - 1 };
  }

  it("never auto-commits or clears: no pause cut, no hard cut, no silence clear", async () => {
    const { session, send } = await setup();
    for (let i = 0; i < 30; i += 1) await send(4000, 100);
    await send(0, 500);
    for (let i = 0; i < 30; i += 1) await send(0, 100);
    expect(session.commitCalls).toBe(0);
    expect(session.clearCalls).toBe(0);
  });

  it("assembles the session's own blocks in order and waits for the last one at finish", async () => {
    const { session, manager, emitted, send, lastSeq } = await setup();
    await send(4000, 500);
    session.emitAutoCommitted("b1");
    session.emitTranscript("b2", "two partial", false);
    await send(4000, 500);
    session.emitAutoCommitted("b2");
    await manager.handleFinish("d", lastSeq());
    expect(session.commitCalls).toBe(1);
    // a background block final arriving after finish must not end the wait for the last block
    session.emitTranscript("b1", "one.", true);
    session.emitCommitted("b3");
    session.emitTranscript("b2", "two.", true);
    await tick();
    expect(emitted.some((m) => m.type === "dictation_stream_final")).toBe(false);
    session.emitTranscript("b3", "three.", true);
    await tick();
    const final = emitted.find((m) => m.type === "dictation_stream_final");
    expect(final?.payload.text).toBe("one. two. three.");
  });
});

it("cancellation during STT bootstrap closes the producer and sends nothing after a late connection", async () => {
  let connected!: () => void;
  const gate = new Promise<void>((resolve) => {
    connected = resolve;
  });
  class ConnectingSession extends FakeRealtimeSession {
    override async connect(): Promise<void> {
      await gate;
    }
  }
  const session = new ConnectingSession();
  const messages: Array<{ type: string }> = [];
  const manager = new DictationStreamManager({
    logger: pino({ level: "silent" }),
    emit: (message) => messages.push(message),
    sessionId: "cancel-bootstrap",
    stt: new FakeSttProvider(session),
  });
  const starting = manager.handleStart("dictation", "audio/pcm;rate=24000;bits=16");
  // The start is acknowledged at once; the client never waits on the STT bootstrap.
  expect(messages).toEqual([
    { type: "dictation_stream_ack", payload: { dictationId: "dictation", ackSeq: -1 } },
  ]);
  manager.handleCancel("dictation");
  expect(session.closed).toBe(true);
  connected();
  await starting;
  expect(messages).toHaveLength(1);
  manager.cleanupAll();
});

it("closes every dictation stream when one provider cleanup fails", async () => {
  class FailingCloseSession extends FakeRealtimeSession {
    override close(): void {
      super.close();
      throw new Error("provider cleanup failed");
    }
  }
  const first = new FailingCloseSession();
  const second = new FakeRealtimeSession();
  const sessions = [first, second];
  const manager = new DictationStreamManager({
    logger: pino({ level: "silent" }),
    sessionId: "cleanup-failure",
    emit: () => {},
    stt: { id: "controlled", createSession: () => sessions.shift()! },
  });
  await manager.handleStart("first", "audio/pcm;rate=24000;bits=16");
  await manager.handleStart("second", "audio/pcm;rate=24000;bits=16");
  expect(() => manager.cleanupAll()).toThrow();
  expect(first.closed).toBe(true);
  expect(second.closed).toBe(true);
  expect(manager.hasDemand).toBe(false);
});

it("a cold STT session never holds up the start: audio and finish wait for it, then deliver once", async () => {
  let connected!: () => void;
  const gate = new Promise<void>((resolve) => {
    connected = resolve;
  });
  class ColdSession extends FakeRealtimeSession {
    override async connect(): Promise<void> {
      await gate;
      this.connected = true;
    }
    override appendPcm16(pcm16le: Buffer): void {
      if (!this.connected) throw new Error("Local STT session not connected");
      super.appendPcm16(pcm16le);
    }
  }
  const session = new ColdSession();
  const messages: Array<{ type: string; payload: unknown }> = [];
  const manager = new DictationStreamManager({
    logger: pino({ level: "silent" }),
    emit: (message) => messages.push(message),
    sessionId: "cold-start",
    stt: new FakeSttProvider(session),
    finalTimeoutMs: 5000,
  });
  const format = "audio/pcm;rate=24000;bits=16";
  const acks = () =>
    messages
      .filter((m) => m.type === "dictation_stream_ack")
      .map((m) => (m.payload as { ackSeq: number }).ackSeq);

  const starting = manager.handleStart("d-cold", format);
  expect(acks()).toEqual([-1]);
  await manager.handleChunk({
    dictationId: "d-cold",
    seq: 0,
    audioBase64: buildPcmBase64(1000, 2400),
    format,
  });
  await manager.handleChunk({
    dictationId: "d-cold",
    seq: 1,
    audioBase64: buildPcmBase64(2000, 2400),
    format,
  });
  expect(acks()).toEqual([-1, 0, 1]);
  expect(session.appended).toHaveLength(0);
  const finishing = manager.handleFinish("d-cold", 1);

  connected();
  await starting;
  await finishing;
  expect(session.appended.map((chunk) => chunk.readInt16LE(0))).toEqual([1000, 2000]);
  expect(session.commitCalls).toBe(1);
  expect(messages.some((m) => m.type === "dictation_stream_finish_accepted")).toBe(true);

  session.emitCommitted("seg-1");
  session.emitTranscript("seg-1", "first words", true);
  await tick();
  const finals = messages.filter((m) => m.type === "dictation_stream_final");
  expect(finals.map((m) => (m.payload as { text: string }).text)).toEqual(["first words"]);
  expect(messages.find((m) => m.type === "dictation_stream_error")).toBeUndefined();
  manager.cleanupAll();
});
