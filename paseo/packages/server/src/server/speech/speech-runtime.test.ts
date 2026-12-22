import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import pino from "pino";

import type { PaseoSpeechConfig } from "../bootstrap.js";
import type { InitializedLocalSpeech } from "./providers/local/runtime.js";
import type { SpeechToTextProvider } from "./speech-provider.js";
import type { LocalSpeechModelId } from "./providers/local/config.js";
import {
  createSpeechService,
  type SpeechReadinessSnapshot,
  type SpeechServiceDependencies,
} from "./speech-runtime.js";

const ensureLocalSpeechModelsMock = vi.fn<(args: { signal?: AbortSignal }) => Promise<unknown>>(
  async () => ({}),
);
const initializeLocalSpeechServicesMock =
  vi.fn<(args: unknown) => Promise<InitializedLocalSpeech>>();
const listMissingLocalSpeechModelsMock = vi.fn(
  async ({ modelIds }: { modelIds: LocalSpeechModelId[] }) => modelIds,
);

// Stands in for importing the OpenAI runtime module (which loads the `openai`
// SDK) and counts the imports, so tests can show it stays unloaded unless
// OpenAI dictation is set.
const openAiRuntime = {
  moduleLoads: 0,
  initializeOpenAiSpeechServices: vi.fn<(args: unknown) => SpeechToTextProvider | null>(),
};

const speechDeps: SpeechServiceDependencies = {
  initializeLocalSpeechServices: (args) => initializeLocalSpeechServicesMock(args),
  ensureLocalSpeechModels: async (args) =>
    (await ensureLocalSpeechModelsMock(args)) as Record<LocalSpeechModelId, string>,
  listMissingLocalSpeechModels: (args) => listMissingLocalSpeechModelsMock(args),
  loadOpenAiSpeechRuntime: async () => {
    openAiRuntime.moduleLoads += 1;
    return {
      initializeOpenAiSpeechServices: (args) => openAiRuntime.initializeOpenAiSpeechServices(args),
    };
  },
};

function createStubStt(id: string): SpeechToTextProvider {
  return {
    id,
    createSession: vi.fn(() => {
      throw new Error("not used in this test");
    }),
  };
}

function rejectWhenAborted(signal?: AbortSignal): Promise<never> {
  return new Promise((_resolve, reject) => {
    signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
  });
}

function createSpeechConfig(providers: PaseoSpeechConfig["providers"]): PaseoSpeechConfig {
  return {
    providers,
    sttLanguages: {
      dictation: "en",
      voice: "en",
    },
  };
}

describe("createSpeechService readiness", () => {
  beforeEach(() => {
    ensureLocalSpeechModelsMock.mockReset();
    ensureLocalSpeechModelsMock.mockResolvedValue({});
    initializeLocalSpeechServicesMock.mockReset();
  });

  it("reports dictation ready once its speech-to-text service exists", async () => {
    const dictationStt = createStubStt("dictation-local");

    initializeLocalSpeechServicesMock.mockResolvedValue({
      dictationSttService: dictationStt,
      localModelConfig: null,
      availability: {
        configured: false,
        modelsDir: null,
      },
      cleanup: () => {},
    });

    const runtime = createSpeechService({
      logger: pino({ level: "silent" }),
      deps: speechDeps,
      speechConfig: createSpeechConfig({
        dictationStt: { provider: "local", enabled: true, explicit: true },
        voiceTurnDetection: { provider: "local", enabled: false, explicit: true },
        voiceStt: { provider: "local", enabled: false, explicit: true },
        voiceTts: { provider: "local", enabled: false, explicit: true },
      }),
    });
    runtime.start();
    await runtime.ready;

    const readiness = runtime.getReadiness();
    expect(readiness.dictation.available).toBe(true);
    expect(readiness.voiceFeature.available).toBe(true);
    expect(readiness.voiceFeature.reasonCode).toBe("ready");

    await runtime.stop();
  });

  it("aborts and joins an in-flight model download when stopped", async () => {
    let downloadSignal: AbortSignal | undefined;
    ensureLocalSpeechModelsMock.mockImplementation(({ signal }: { signal?: AbortSignal }) => {
      downloadSignal = signal;
      return rejectWhenAborted(signal);
    });
    initializeLocalSpeechServicesMock.mockResolvedValue({
      dictationSttService: null,
      localModelConfig: {
        modelsDir: "/tmp/missing-local-speech-models",
        defaultModelIds: ["parakeet-tdt-0.6b-v2-int8"],
      },
      availability: {
        configured: true,
        modelsDir: "/tmp/missing-local-speech-models",
      },
      cleanup: () => {},
    });

    const runtime = createSpeechService({
      logger: pino({ level: "silent" }),
      deps: speechDeps,
      speechConfig: createSpeechConfig({
        dictationStt: { provider: "local", enabled: true, explicit: true },
        voiceTurnDetection: { provider: "local", enabled: false, explicit: true },
        voiceStt: { provider: "local", enabled: false, explicit: true },
        voiceTts: { provider: "local", enabled: false, explicit: true },
      }),
    });
    runtime.start();
    await runtime.ready;
    expect(ensureLocalSpeechModelsMock).toHaveBeenCalledOnce();

    await runtime.stop();

    expect(downloadSignal?.aborted).toBe(true);
  });
});

describe("createSpeechService OpenAI runtime loading", () => {
  beforeEach(() => {
    ensureLocalSpeechModelsMock.mockReset();
    ensureLocalSpeechModelsMock.mockResolvedValue({});
    initializeLocalSpeechServicesMock.mockReset();
    openAiRuntime.initializeOpenAiSpeechServices.mockReset();
    openAiRuntime.moduleLoads = 0;
  });

  it("does not load the OpenAI runtime when dictation uses the local provider", async () => {
    initializeLocalSpeechServicesMock.mockResolvedValue({
      dictationSttService: createStubStt("dictation-local"),
      localModelConfig: null,
      availability: { configured: false, modelsDir: null },
      cleanup: () => {},
    });

    const runtime = createSpeechService({
      logger: pino({ level: "silent" }),
      deps: speechDeps,
      openaiConfig: { stt: { apiKey: "sk-test" } },
      speechConfig: createSpeechConfig({
        dictationStt: { provider: "local", enabled: true, explicit: true },
        voiceTurnDetection: { provider: "local", enabled: false, explicit: true },
        voiceStt: { provider: "local", enabled: false, explicit: true },
        voiceTts: { provider: "local", enabled: false, explicit: true },
      }),
    });
    runtime.start();
    await runtime.ready;

    expect(runtime.resolveDictationStt()?.id).toBe("dictation-local");
    expect(openAiRuntime.moduleLoads).toBe(0);
    await runtime.stop();
  });

  it("does not load the OpenAI runtime when OpenAI dictation has no key", async () => {
    initializeLocalSpeechServicesMock.mockResolvedValue({
      dictationSttService: null,
      localModelConfig: null,
      availability: { configured: false, modelsDir: null },
      cleanup: () => {},
    });

    const runtime = createSpeechService({
      logger: pino({ level: "silent" }),
      deps: speechDeps,
      speechConfig: createSpeechConfig({
        dictationStt: { provider: "openai", enabled: true, explicit: true },
        voiceTurnDetection: { provider: "local", enabled: false, explicit: true },
        voiceStt: { provider: "local", enabled: false, explicit: true },
        voiceTts: { provider: "local", enabled: false, explicit: true },
      }),
    });
    runtime.start();
    await runtime.ready;

    expect(runtime.resolveDictationStt()).toBeNull();
    expect(openAiRuntime.moduleLoads).toBe(0);
    await runtime.stop();
  });

  it("loads the OpenAI runtime during start when OpenAI dictation is configured", async () => {
    const cloudStt = createStubStt("dictation-openai");
    openAiRuntime.initializeOpenAiSpeechServices.mockReturnValue(cloudStt);
    initializeLocalSpeechServicesMock.mockResolvedValue({
      dictationSttService: null,
      localModelConfig: null,
      availability: { configured: false, modelsDir: null },
      cleanup: () => {},
    });

    const runtime = createSpeechService({
      logger: pino({ level: "silent" }),
      deps: speechDeps,
      openaiConfig: { stt: { apiKey: "sk-test" } },
      speechConfig: createSpeechConfig({
        dictationStt: { provider: "openai", enabled: true, explicit: true },
        voiceTurnDetection: { provider: "local", enabled: false, explicit: true },
        voiceStt: { provider: "local", enabled: false, explicit: true },
        voiceTts: { provider: "local", enabled: false, explicit: true },
      }),
    });
    runtime.start();
    await runtime.ready;

    // Ready means the cloud STT exists, so the first dictation does not pay for the SDK load.
    expect(openAiRuntime.moduleLoads).toBe(1);
    expect(runtime.resolveDictationStt()).toBe(cloudStt);
    expect(runtime.getReadiness().dictation.available).toBe(true);
    await runtime.stop();
  });
});

describe("createSpeechService waiting for local models", () => {
  const TMP = path.resolve(".test-tmp-speech-runtime");
  const MODEL_ID = "parakeet-tdt-0.6b-v2-int8";
  let modelsDir: string;
  let modelsInstalled: boolean;

  const localSpeechConfig = createSpeechConfig({
    dictationStt: { provider: "local", enabled: true, explicit: true },
    voiceTurnDetection: { provider: "local", enabled: false, explicit: true },
    voiceStt: { provider: "local", enabled: false, explicit: true },
    voiceTts: { provider: "local", enabled: false, explicit: true },
  });

  beforeEach(() => {
    modelsDir = path.join(TMP, `models-${Math.random().toString(36).slice(2)}`);
    modelsInstalled = false;
    ensureLocalSpeechModelsMock.mockReset();
    ensureLocalSpeechModelsMock.mockRejectedValue(new Error("network unreachable"));
    listMissingLocalSpeechModelsMock.mockImplementation(async ({ modelIds }) =>
      modelsInstalled ? [] : modelIds,
    );
    initializeLocalSpeechServicesMock.mockReset();
    initializeLocalSpeechServicesMock.mockImplementation(async () => ({
      dictationSttService: modelsInstalled ? createStubStt("dictation-local") : null,
      localModelConfig: { modelsDir, defaultModelIds: [MODEL_ID] },
      availability: { configured: true, modelsDir },
      cleanup: () => {},
    }));
  });

  afterEach(() => {
    vi.useRealTimers();
    listMissingLocalSpeechModelsMock.mockImplementation(async ({ modelIds }) => modelIds);
  });

  afterAll(() => {
    rmSync(TMP, { recursive: true, force: true });
  });

  function waitForReadiness(
    runtime: ReturnType<typeof createSpeechService>,
    predicate: (snapshot: SpeechReadinessSnapshot) => boolean,
  ): Promise<void> {
    // Each test stops its runtime, so the listener needs no unsubscribe.
    return new Promise((resolve) => {
      runtime.onReadinessChange((snapshot) => {
        if (predicate(snapshot)) resolve();
      });
    });
  }

  function waitForDictationAvailable(
    runtime: ReturnType<typeof createSpeechService>,
  ): Promise<void> {
    return waitForReadiness(runtime, (snapshot) => snapshot.dictation.available);
  }

  function waitForDownloadFailure(runtime: ReturnType<typeof createSpeechService>): Promise<void> {
    return waitForReadiness(
      runtime,
      (snapshot) => snapshot.download.error !== null && !snapshot.download.inProgress,
    );
  }

  it("does not poll the models while it waits", async () => {
    vi.useFakeTimers();
    const runtime = createSpeechService({
      logger: pino({ level: "silent" }),
      deps: speechDeps,
      speechConfig: localSpeechConfig,
    });
    const downloadFailed = waitForDownloadFailure(runtime);
    runtime.start();
    await runtime.ready;
    await downloadFailed;
    const checksBefore = listMissingLocalSpeechModelsMock.mock.calls.length;

    await vi.advanceTimersByTimeAsync(60_000);

    expect(listMissingLocalSpeechModelsMock.mock.calls.length).toBe(checksBefore);
    expect(runtime.getReadiness().dictation.available).toBe(false);
    await runtime.stop();
  });

  it("becomes ready when models are installed into the models directory", async () => {
    const runtime = createSpeechService({
      logger: pino({ level: "silent" }),
      deps: speechDeps,
      speechConfig: localSpeechConfig,
    });
    const downloadFailed = waitForDownloadFailure(runtime);
    runtime.start();
    await runtime.ready;
    await downloadFailed;
    expect(runtime.getReadiness().dictation.available).toBe(false);

    const available = waitForDictationAvailable(runtime);
    // What a manual install or a pack does: put the model directory in place.
    modelsInstalled = true;
    mkdirSync(path.join(modelsDir, "sherpa-onnx-nemo-parakeet"), { recursive: true });
    writeFileSync(path.join(modelsDir, "sherpa-onnx-nemo-parakeet", "tokens.txt"), "a 0\n");
    await available;

    expect(runtime.resolveDictationStt()?.id).toBe("dictation-local");
    await runtime.stop();
  });

  it("rechecks when a client asks for readiness while dictation is unavailable", async () => {
    vi.useFakeTimers();
    const runtime = createSpeechService({
      logger: pino({ level: "silent" }),
      deps: speechDeps,
      speechConfig: localSpeechConfig,
    });
    const downloadFailed = waitForDownloadFailure(runtime);
    runtime.start();
    await runtime.ready;
    await downloadFailed;

    // Models that appeared without a file event the runtime saw (e.g. no watcher).
    modelsInstalled = true;
    const available = waitForDictationAvailable(runtime);
    expect(runtime.getReadiness().dictation.available).toBe(false);
    await available;

    expect(runtime.getReadiness().dictation.available).toBe(true);
    await runtime.stop();
  });
});
