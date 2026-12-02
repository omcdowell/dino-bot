/**
 * @vitest-environment jsdom
 */
import { act, renderHook } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionOutboundMessage } from "@getpaseo/protocol/messages";
import type { DictationAudioSourceConfig } from "./use-dictation-audio-source.types";
import { resolveInterruptedDictation } from "./use-dictation.shared";
import {
  DICTATION_NO_SPEECH_MESSAGE,
  DICTATION_NOTHING_RECORDED_MESSAGE,
  dictationVault,
} from "@/dictation/dictation-vault";

const mocks = vi.hoisted(() => ({
  audioConfig: null as null | DictationAudioSourceConfig,
  audioStart: vi.fn(async () => {}),
  audioStop: vi.fn(async (_options?: { discard?: boolean }) => {}),
  // The device can encode Opus: the format follows the daemon's flag.
  prepareFormat: vi.fn((preferOpus: boolean) =>
    preferOpus ? "audio/opus;rate=16000;channels=1;framing=len16" : "audio/pcm;rate=16000;bits=16",
  ),
}));

// Each test starts with no dictations left over from the one before.
beforeEach(() => dictationVault.resetForTests());

vi.mock("@/hooks/use-dictation-audio-source", () => ({
  useDictationAudioSource: (config: DictationAudioSourceConfig) => {
    mocks.audioConfig = config;
    return {
      start: mocks.audioStart,
      stop: mocks.audioStop,
      volume: 0,
      prepareFormat: mocks.prepareFormat,
    };
  },
}));

const { useDictation } = await import("./use-dictation");

class FakeClient {
  isConnected = true;
  dictationOpus = false;
  starts: { dictationId: string; format: string }[] = [];
  chunkFormats: string[] = [];
  supportsDictationOpus(): boolean {
    return this.dictationOpus;
  }
  finishes: { dictationId: string; finalSeq: number }[] = [];
  cancels: string[] = [];
  private readonly listeners = new Set<(message: SessionOutboundMessage) => void>();

  async startDictationStream(dictationId: string, format: string): Promise<void> {
    this.starts.push({ dictationId, format });
  }
  sendDictationStreamChunk(dictationId: string, seq: number, _audio: string, format: string): void {
    this.chunkFormats.push(format);
    for (const listener of this.listeners) {
      listener({
        type: "dictation_stream_ack",
        payload: { dictationId, ackSeq: seq },
      } as SessionOutboundMessage);
    }
  }
  async finishDictationStream(dictationId: string, finalSeq: number) {
    this.finishes.push({ dictationId, finalSeq });
    return { dictationId, text: "what I said before the call" };
  }
  cancelDictationStream(dictationId: string): void {
    this.cancels.push(dictationId);
  }
  subscribeRawMessages(handler: (message: SessionOutboundMessage) => void): () => void {
    this.listeners.add(handler);
    return () => this.listeners.delete(handler);
  }
  subscribeConnectionStatus(): () => void {
    return () => {};
  }
  on(): () => void {
    return () => {};
  }
}

function setup(client: FakeClient, options: { stopTailMs?: number } = {}) {
  const onTranscript = vi.fn();
  const onPermanentFailure = vi.fn();
  const onError = vi.fn();
  const hook = renderHook(() =>
    useDictation({
      client: client as never,
      serverId: "srv",
      target: "agent:srv:a1",
      onTranscript,
      onPermanentFailure,
      onError,
      canConfirm: () => client.isConnected,
      ...options,
    }),
  );
  return { hook, onTranscript, onPermanentFailure, onError };
}

async function flush() {
  await act(async () => {
    for (let i = 0; i < 5; i++) await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

describe("useDictation audio interruption (call, Siri)", () => {
  beforeEach(() => {
    mocks.audioConfig = null;
    vi.clearAllMocks();
  });

  it("stops and transcribes what was captured before the interruption", async () => {
    const client = new FakeClient();
    const { hook, onTranscript, onPermanentFailure } = setup(client);

    await act(() => hook.result.current.startDictation());
    expect(hook.result.current.isRecording).toBe(true);
    act(() => {
      mocks.audioConfig!.onAudioSegment("AAAA");
      mocks.audioConfig!.onAudioSegment("BBBB");
    });
    await flush();

    act(() => mocks.audioConfig!.onInterruption?.());
    await flush();

    expect(mocks.audioStop).toHaveBeenCalled();
    expect(client.finishes).toEqual([{ dictationId: expect.any(String), finalSeq: 1 }]);
    expect(onTranscript).toHaveBeenCalledWith("what I said before the call", expect.anything());
    expect(onPermanentFailure).not.toHaveBeenCalled();
    expect(hook.result.current.status).toBe("idle");
    expect(hook.result.current.isRecording).toBe(false);
  });

  it("keeps the audio for retry when the daemon is unreachable", async () => {
    const client = new FakeClient();
    const { hook, onTranscript, onPermanentFailure } = setup(client);

    await act(() => hook.result.current.startDictation());
    client.isConnected = false;
    act(() => mocks.audioConfig!.onAudioSegment("AAAA"));
    act(() => mocks.audioConfig!.onInterruption?.());
    await flush();

    expect(mocks.audioStop).toHaveBeenCalled();
    expect(onTranscript).not.toHaveBeenCalled();
    expect(onPermanentFailure).toHaveBeenCalledTimes(1);
    expect(hook.result.current.status).toBe("failed");
    expect(hook.result.current.isRecording).toBe(false);

    client.isConnected = true;
    await act(() => hook.result.current.retryFailedDictation());
    expect(client.finishes).toEqual([{ dictationId: expect.any(String), finalSeq: 0 }]);
    expect(onTranscript).toHaveBeenCalledWith("what I said before the call", expect.anything());
  });

  it("just stops when nothing was captured yet", async () => {
    const client = new FakeClient();
    const { hook, onTranscript, onPermanentFailure } = setup(client);

    await act(() => hook.result.current.startDictation());
    act(() => mocks.audioConfig!.onInterruption?.());
    await flush();

    expect(mocks.audioStop).toHaveBeenCalled();
    expect(client.finishes).toEqual([]);
    expect(onTranscript).not.toHaveBeenCalled();
    expect(onPermanentFailure).not.toHaveBeenCalled();
    expect(hook.result.current.status).toBe("idle");
    expect(hook.result.current.isRecording).toBe(false);
  });

  it("ignores an interruption when not dictating", async () => {
    const client = new FakeClient();
    const { hook } = setup(client);
    act(() => mocks.audioConfig!.onInterruption?.());
    await flush();
    expect(mocks.audioStop).not.toHaveBeenCalled();
    expect(hook.result.current.status).toBe("idle");
  });
});

describe("resolveInterruptedDictation", () => {
  it("finalizes captured audio when the daemon is reachable", () => {
    expect(resolveInterruptedDictation({ hasCapturedAudio: true, canFinalize: true })).toBe(
      "finalize",
    );
  });
  it("keeps captured audio for retry when it is not", () => {
    expect(
      resolveInterruptedDictation({
        hasCapturedAudio: true,
        canFinalize: false,
      }),
    ).toBe("keep-for-retry");
  });
  it("discards an empty dictation", () => {
    expect(
      resolveInterruptedDictation({
        hasCapturedAudio: false,
        canFinalize: true,
      }),
    ).toBe("discard");
  });
});

describe("useDictation audio format (dictationOpus feature flag)", () => {
  beforeEach(() => {
    mocks.audioConfig = null;
    vi.clearAllMocks();
  });

  it("records Opus when the daemon advertises dictationOpus", async () => {
    const client = new FakeClient();
    client.dictationOpus = true;
    const { hook } = setup(client);
    await act(() => hook.result.current.startDictation());
    act(() => mocks.audioConfig!.onAudioSegment("AAAA"));
    await flush();
    expect(mocks.prepareFormat).toHaveBeenCalledWith(true);
    expect(client.starts.map((s) => s.format)).toEqual([
      "audio/opus;rate=16000;channels=1;framing=len16",
    ]);
    expect(client.chunkFormats).toEqual(["audio/opus;rate=16000;channels=1;framing=len16"]);
  });

  it("records PCM for a daemon without the flag (today's daemon)", async () => {
    const client = new FakeClient();
    const { hook } = setup(client);
    await act(() => hook.result.current.startDictation());
    act(() => mocks.audioConfig!.onAudioSegment("AAAA"));
    await flush();
    expect(mocks.prepareFormat).toHaveBeenCalledWith(false);
    expect(client.starts.map((s) => s.format)).toEqual(["audio/pcm;rate=16000;bits=16"]);
    expect(client.chunkFormats).toEqual(["audio/pcm;rate=16000;bits=16"]);
  });

  it("cancel drops the encoder tail instead of sending it", async () => {
    const client = new FakeClient();
    client.dictationOpus = true;
    const { hook } = setup(client);
    await act(() => hook.result.current.startDictation());
    await act(() => hook.result.current.cancelDictation());
    expect(mocks.audioStop).toHaveBeenCalledWith({ discard: true });
  });
});

describe("useDictation stop tail (clipped last word)", () => {
  beforeEach(() => {
    mocks.audioConfig = null;
    vi.clearAllMocks();
  });

  it("keeps capturing for the tail after confirm and sends that audio before finishing", async () => {
    const client = new FakeClient();
    const { hook, onTranscript } = setup(client, { stopTailMs: 60 });
    await act(() => hook.result.current.startDictation());
    act(() => mocks.audioConfig!.onAudioSegment("AAAA"));
    await flush();

    let confirmed!: Promise<void>;
    act(() => {
      confirmed = hook.result.current.confirmDictation();
    });
    // The end of the last word arrives after the tap.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(mocks.audioStop).not.toHaveBeenCalled();
    act(() => mocks.audioConfig!.onAudioSegment("BBBB"));
    await act(() => confirmed);

    expect(mocks.audioStop).toHaveBeenCalledTimes(1);
    expect(client.chunkFormats).toHaveLength(2);
    expect(client.finishes).toHaveLength(1);
    expect(client.finishes[0]!.finalSeq).toBe(1);
    expect(onTranscript).toHaveBeenCalled();
  });

  it("defaults to a 400 ms tail", async () => {
    const { DICTATION_STOP_TAIL_MS } = await import("./use-dictation.shared");
    expect(DICTATION_STOP_TAIL_MS).toBe(400);
  });

  it("cancel during the tail discards instead of finishing", async () => {
    const client = new FakeClient();
    const { hook, onTranscript } = setup(client, { stopTailMs: 60 });
    await act(() => hook.result.current.startDictation());
    act(() => mocks.audioConfig!.onAudioSegment("AAAA"));
    await flush();

    let confirmed!: Promise<void>;
    act(() => {
      confirmed = hook.result.current.confirmDictation();
    });
    await act(() => hook.result.current.cancelDictation());
    await act(() => confirmed);

    expect(mocks.audioStop).toHaveBeenCalledTimes(1);
    expect(mocks.audioStop).toHaveBeenCalledWith({ discard: true });
    expect(client.finishes).toHaveLength(0);
    expect(onTranscript).not.toHaveBeenCalled();
  });

  it("an interruption stops at once (the mic is already gone)", async () => {
    const client = new FakeClient();
    const { hook } = setup(client, { stopTailMs: 10_000 });
    await act(() => hook.result.current.startDictation());
    act(() => mocks.audioConfig!.onAudioSegment("AAAA"));
    await flush();
    act(() => mocks.audioConfig!.onInterruption?.());
    await flush();
    expect(mocks.audioStop).toHaveBeenCalled();
    expect(client.finishes).toHaveLength(1);
  });
});

/*
 * DS1: a dictation is never lost when the screen that started it goes away. The bots group screen
 * remounts when the host runtime switches route (new DaemonClient, plugin re-evaluated) or the
 * bots plugin reloads; an agent composer can unmount the same way. Before DS1 the unmount threw the
 * captured audio away with no finish, no text, no error (DD1, 18 Nov).
 */
interface Deferred {
  resolve: (text: string) => void;
  reject: (error: Error) => void;
}

class DurableFakeClient {
  isConnected = true;
  starts: { dictationId: string; resume: boolean }[] = [];
  finishes: { dictationId: string; finalSeq: number }[] = [];
  cancels: string[] = [];
  chunks = 0;
  text = "the sentence I was saying";
  /** When set, finish waits for the test to settle it. */
  holdFinish = false;
  held: Deferred[] = [];
  failFinish: Error | null = null;
  private readonly listeners = new Set<(message: SessionOutboundMessage) => void>();

  supportsDictationOpus(): boolean {
    return false;
  }
  async startDictationStream(dictationId: string, _format: string, options?: { resume?: boolean }) {
    this.starts.push({ dictationId, resume: options?.resume === true });
  }
  sendDictationStreamChunk(dictationId: string, seq: number): void {
    this.chunks += 1;
    for (const listener of this.listeners) {
      listener({
        type: "dictation_stream_ack",
        payload: { dictationId, ackSeq: seq },
      } as SessionOutboundMessage);
    }
  }
  async finishDictationStream(dictationId: string, finalSeq: number) {
    this.finishes.push({ dictationId, finalSeq });
    if (this.failFinish) throw this.failFinish;
    if (this.holdFinish) {
      const text = await new Promise<string>((resolve, reject) => {
        this.held.push({ resolve, reject });
      });
      return { dictationId, text };
    }
    return { dictationId, text: this.text };
  }
  cancelDictationStream(dictationId: string): void {
    this.cancels.push(dictationId);
  }
  subscribeRawMessages(handler: (message: SessionOutboundMessage) => void): () => void {
    this.listeners.add(handler);
    return () => this.listeners.delete(handler);
  }
  subscribeConnectionStatus(): () => void {
    return () => {};
  }
  on(): () => void {
    return () => {};
  }
}

const TARGET = "plugin:host-1:group:g1";

function mount(client: DurableFakeClient, target = TARGET) {
  const onTranscript = vi.fn();
  const onError = vi.fn();
  const onPermanentFailure = vi.fn();
  const hook = renderHook(() =>
    useDictation({
      client: client as never,
      serverId: "host-1",
      target,
      onTranscript,
      onError,
      onPermanentFailure,
      canConfirm: () => client.isConnected,
      stopTailMs: 0,
    }),
  );
  return { hook, onTranscript, onError, onPermanentFailure };
}

/** The confirm fails on purpose; the test reads the result from the hook state. */
function ignoreFailure(promise: Promise<void>): Promise<void> {
  return promise.catch(() => undefined);
}

async function flushLong() {
  await act(async () => {
    for (let i = 0; i < 10; i++) await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

async function recordSegments(screen: ReturnType<typeof mount>, count: number) {
  await act(() => screen.hook.result.current.startDictation());
  act(() => {
    for (let i = 0; i < count; i++) mocks.audioConfig!.onAudioSegment("AAAA");
  });
  await flushLong();
  expect(screen.hook.result.current.isRecording).toBe(true);
}

describe("DS1: the screen goes away mid-dictation", () => {
  beforeEach(async () => {
    mocks.audioConfig = null;
    vi.clearAllMocks();
    await dictationVault.resetForTests();
  });

  it("route switch / plugin reload while recording: the text lands in the remounted composer", async () => {
    const client = new DurableFakeClient();
    const first = mount(client);
    await recordSegments(first, 50);

    first.hook.unmount();
    await flushLong();
    expect(mocks.audioStop).toHaveBeenCalledWith(); // stopped, not discarded
    expect(client.finishes).toEqual([{ dictationId: expect.any(String), finalSeq: 49 }]);

    const second = mount(client);
    await flushLong();
    expect(second.onTranscript).toHaveBeenCalledTimes(1);
    expect(second.onTranscript).toHaveBeenCalledWith(
      "the sentence I was saying",
      expect.anything(),
    );
    expect(first.onTranscript).not.toHaveBeenCalled();
    expect(second.hook.result.current.status).toBe("idle");
    expect(dictationVault.list()).toEqual([]);
  });

  it("the transcript arrives after the composer is gone: it waits and lands on the next mount", async () => {
    const client = new DurableFakeClient();
    client.holdFinish = true;
    const first = mount(client);
    await recordSegments(first, 5);
    await act(async () => {
      void first.hook.result.current.confirmDictation();
    });
    await flushLong();
    expect(first.hook.result.current.status).toBe("uploading");

    first.hook.unmount();
    await flushLong();
    act(() => client.held[0]!.resolve("late words"));
    await flushLong();
    expect(first.onTranscript).not.toHaveBeenCalled();
    expect(dictationVault.list().map((r) => r.state)).toEqual(["transcribed"]);

    const second = mount(client);
    await flushLong();
    expect(second.onTranscript).toHaveBeenCalledWith("late words", expect.anything());
    expect(client.finishes).toHaveLength(1);
    expect(dictationVault.list()).toEqual([]);
  });

  it("a remounted composer shows the spinner while the detached transcript is still on its way", async () => {
    const client = new DurableFakeClient();
    client.holdFinish = true;
    const first = mount(client);
    await recordSegments(first, 5);
    first.hook.unmount();
    await flushLong();

    const second = mount(client);
    await flushLong();
    expect(second.hook.result.current.status).toBe("uploading");
    expect(second.hook.result.current.isProcessing).toBe(true);

    act(() => client.held[0]!.resolve("words"));
    await flushLong();
    expect(second.onTranscript).toHaveBeenCalledWith("words", expect.anything());
    expect(second.hook.result.current.status).toBe("idle");
  });

  it("socket gone when the screen unmounts: kept, retried when the host is back, then delivered", async () => {
    const client = new DurableFakeClient();
    const first = mount(client);
    await recordSegments(first, 3);
    client.isConnected = false;

    first.hook.unmount();
    await flushLong();
    expect(client.finishes).toEqual([]);
    expect(dictationVault.list().map((r) => r.state)).toEqual(["failed"]);

    client.isConnected = true;
    await act(async () => {
      dictationVault.hostOnline("host-1");
    });
    await flushLong();
    expect(client.finishes).toHaveLength(1);
    // Replayed on the same dictationId (the daemon dedupes on it).
    expect(new Set(client.starts.map((s) => s.dictationId)).size).toBe(1);

    const second = mount(client);
    await flushLong();
    expect(second.onTranscript).toHaveBeenCalledWith(
      "the sentence I was saying",
      expect.anything(),
    );
  });

  it("a background retry while the composer still shows the failure sends one finish", async () => {
    // Found in the real run: the vault notified before marking the finish in flight, the mounted
    // composer followed the retry and started a second finish on the wire.
    const client = new DurableFakeClient();
    client.failFinish = new Error("Daemon client closed");
    const screen = mount(client);
    await recordSegments(screen, 5);
    const confirm = screen.hook.result.current.confirmDictation;
    await act(() => ignoreFailure(confirm()));
    await flushLong();
    expect(screen.hook.result.current.status).toBe("failed");
    expect(client.finishes).toHaveLength(1);

    client.failFinish = null;
    await act(async () => {
      dictationVault.hostOnline("host-1");
    });
    await flushLong();
    expect(client.finishes).toHaveLength(2);
    expect(screen.onTranscript).toHaveBeenCalledTimes(1);
    expect(screen.hook.result.current.status).toBe("idle");
  });

  it("finish keeps failing: the next mount shows the failed state with retry, never silence", async () => {
    const client = new DurableFakeClient();
    client.failFinish = new Error("Timeout waiting for dictation finalization");
    const first = mount(client);
    await recordSegments(first, 3);
    first.hook.unmount();
    await flushLong();

    const second = mount(client);
    await flushLong();
    expect(second.hook.result.current.status).toBe("failed");
    expect(second.hook.result.current.error).toContain("Timeout");

    client.failFinish = null;
    await act(() => second.hook.result.current.retryFailedDictation());
    await flushLong();
    expect(second.onTranscript).toHaveBeenCalledWith(
      "the sentence I was saying",
      expect.anything(),
    );
    expect(second.hook.result.current.status).toBe("idle");
    expect(dictationVault.list()).toEqual([]);
  });

  it("delivers to the composer it was dictated in, not another one", async () => {
    const client = new DurableFakeClient();
    const first = mount(client, "agent:host-1:a1");
    await recordSegments(first, 3);
    first.hook.unmount();
    await flushLong();

    const other = mount(client, "agent:host-1:a2");
    await flushLong();
    expect(other.onTranscript).not.toHaveBeenCalled();
    other.hook.unmount();

    const back = mount(client, "agent:host-1:a1");
    await flushLong();
    expect(back.onTranscript).toHaveBeenCalledTimes(1);
  });

  it("an explicit cancel discards, and a discard of a failed dictation releases it", async () => {
    const client = new DurableFakeClient();
    const screen = mount(client);
    await recordSegments(screen, 3);
    await act(() => screen.hook.result.current.cancelDictation());
    expect(dictationVault.list()).toEqual([]);
    expect(mocks.audioStop).toHaveBeenCalledWith({ discard: true });

    client.failFinish = new Error("boom");
    await recordSegments(screen, 3);
    await act(() => screen.hook.result.current.confirmDictation());
    await flushLong();
    expect(screen.hook.result.current.status).toBe("failed");
    act(() => screen.hook.result.current.discardFailedDictation());
    expect(dictationVault.list()).toEqual([]);
  });

  it("the attached composer delivers once, even with the vault notifying in between", async () => {
    const client = new DurableFakeClient();
    const screen = mount(client);
    await recordSegments(screen, 3);
    await act(() => screen.hook.result.current.confirmDictation());
    await flushLong();
    expect(screen.onTranscript).toHaveBeenCalledTimes(1);
    expect(dictationVault.list()).toEqual([]);
  });
});

/**
 * DS2 gap 3: an empty transcript went back to idle with no notice and dropped the audio. Now it
 * shows the failed state with a notice, keeps the audio for retry/discard, and a retry is a fresh
 * STT pass (the daemon would otherwise answer the same id from its cached empty text).
 */
describe("DS2: an empty transcript is never silent", () => {
  beforeEach(async () => {
    mocks.audioConfig = null;
    vi.clearAllMocks();
    await dictationVault.resetForTests();
  });

  it("shows a notice, keeps the audio, and a retry runs a fresh pass that delivers", async () => {
    const client = new DurableFakeClient();
    client.text = "   ";
    const screen = mount(client);
    await recordSegments(screen, 4);
    await act(() => ignoreFailure(screen.hook.result.current.confirmDictation()));
    await flushLong();

    expect(screen.onTranscript).not.toHaveBeenCalled();
    expect(screen.hook.result.current.status).toBe("failed");
    expect(screen.hook.result.current.error).toBe(DICTATION_NO_SPEECH_MESSAGE);
    expect(screen.onError).toHaveBeenCalledWith(
      expect.objectContaining({ message: DICTATION_NO_SPEECH_MESSAGE }),
    );
    expect(dictationVault.list()).toEqual([
      expect.objectContaining({ state: "failed", noSpeech: true }),
    ]);

    // Not retried on its own: the host was never the problem.
    await act(async () => dictationVault.hostOnline("host-1"));
    await flushLong();
    expect(client.finishes).toHaveLength(1);

    client.text = "second try words";
    await act(() => screen.hook.result.current.retryFailedDictation());
    await flushLong();
    const id = client.finishes[0]!.dictationId;
    expect(client.cancels).toContain(id); // dropped the cached empty final
    expect(client.starts.at(-1)).toEqual({ dictationId: id, resume: false });
    expect(screen.onTranscript).toHaveBeenCalledTimes(1);
    expect(screen.onTranscript).toHaveBeenCalledWith("second try words", expect.anything());
    expect(screen.hook.result.current.status).toBe("idle");
    expect(dictationVault.list()).toEqual([]);
  });

  it("discard after an empty transcript releases the recording", async () => {
    const client = new DurableFakeClient();
    client.text = "";
    const screen = mount(client);
    await recordSegments(screen, 2);
    await act(() => ignoreFailure(screen.hook.result.current.confirmDictation()));
    await flushLong();
    expect(screen.hook.result.current.status).toBe("failed");
    act(() => screen.hook.result.current.discardFailedDictation());
    expect(dictationVault.list()).toEqual([]);
    expect(screen.hook.result.current.status).toBe("idle");
  });

  it("an empty transcript for a composer that went away shows on the next mount", async () => {
    const client = new DurableFakeClient();
    client.text = "";
    const first = mount(client);
    await recordSegments(first, 3);
    first.hook.unmount();
    await flushLong();

    const second = mount(client);
    await flushLong();
    expect(second.onTranscript).not.toHaveBeenCalled();
    expect(second.hook.result.current.status).toBe("failed");
    expect(second.hook.result.current.error).toBe(DICTATION_NO_SPEECH_MESSAGE);
  });

  it("confirm with nothing captured says so instead of going quiet", async () => {
    const client = new DurableFakeClient();
    const screen = mount(client);
    await act(() => screen.hook.result.current.startDictation());
    await act(() => screen.hook.result.current.confirmDictation());
    await flushLong();
    expect(screen.onError).toHaveBeenCalledWith(
      expect.objectContaining({ message: DICTATION_NOTHING_RECORDED_MESSAGE }),
    );
    expect(screen.hook.result.current.status).toBe("idle");
  });
});
