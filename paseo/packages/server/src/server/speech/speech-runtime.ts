import { mkdirSync, watch, type FSWatcher } from "node:fs";
import type { Logger } from "pino";

import type { PaseoOpenAIConfig, PaseoSpeechConfig } from "../bootstrap.js";
import type { LocalSpeechModelId } from "./providers/local/config.js";
import { ensureLocalSpeechModels, listMissingLocalSpeechModels } from "./providers/local/models.js";
import { initializeLocalSpeechServices } from "./providers/local/runtime.js";
import {
  getOpenAiSpeechAvailability,
  isOpenAiDictationConfigured,
  validateOpenAiCredentialRequirements,
} from "./providers/openai/credentials.js";
import type { SpeechToTextProvider } from "./speech-provider.js";
import type { RequestedSpeechProviders } from "./speech-types.js";

export type SpeechReadinessReasonCode =
  | "ready"
  | "disabled"
  | "model_download_in_progress"
  | "models_missing"
  | "model_download_failed"
  | "stt_unavailable";

export interface SpeechReadinessState {
  enabled: boolean;
  available: boolean;
  reasonCode: SpeechReadinessReasonCode;
  message: string;
  retryable: boolean;
  missingModelIds: LocalSpeechModelId[];
}

export interface SpeechReadinessSnapshot {
  generatedAt: string;
  requiredLocalModelIds: LocalSpeechModelId[];
  missingLocalModelIds: LocalSpeechModelId[];
  download: {
    inProgress: boolean;
    error: string | null;
  };
  dictation: SpeechReadinessState;
  voiceFeature: SpeechReadinessState;
}

function resolveRequestedSpeechProviders(
  speechConfig: PaseoSpeechConfig | null,
): RequestedSpeechProviders {
  const defaults: RequestedSpeechProviders = {
    dictationStt: { provider: "local", explicit: false, enabled: true },
    voiceTurnDetection: { provider: "local", explicit: false, enabled: true },
    voiceStt: { provider: "local", explicit: false, enabled: true },
    voiceTts: { provider: "local", explicit: false, enabled: true },
  };

  const fromConfig = speechConfig?.providers;
  if (!fromConfig) {
    return defaults;
  }

  return {
    dictationStt: fromConfig.dictationStt ?? defaults.dictationStt,
    voiceTurnDetection: fromConfig.voiceTurnDetection ?? defaults.voiceTurnDetection,
    voiceStt: fromConfig.voiceStt ?? defaults.voiceStt,
    voiceTts: fromConfig.voiceTts ?? defaults.voiceTts,
  };
}

function joinModelIds(modelIds: LocalSpeechModelId[]): string {
  if (modelIds.length === 0) {
    return "none";
  }
  return modelIds.join(", ");
}

function buildDictationReadiness(params: {
  providers: RequestedSpeechProviders;
  dictationSttService: SpeechToTextProvider | null;
}): SpeechReadinessState {
  const enabled = params.providers.dictationStt.enabled !== false;
  if (!enabled) {
    return {
      enabled: false,
      available: false,
      reasonCode: "disabled",
      message: "Dictation is disabled in daemon config.",
      retryable: false,
      missingModelIds: [],
    };
  }
  if (!params.dictationSttService) {
    return {
      enabled: true,
      available: false,
      reasonCode: "stt_unavailable",
      message: "Dictation is unavailable: speech-to-text service is not ready.",
      retryable: false,
      missingModelIds: [],
    };
  }
  return {
    enabled: true,
    available: true,
    reasonCode: "ready",
    message: "Dictation is ready.",
    retryable: false,
    missingModelIds: [],
  };
}

function buildVoiceFeatureReadiness(params: {
  dictation: SpeechReadinessState;
  missingLocalModelIds: LocalSpeechModelId[];
  backgroundDownloadInProgress: boolean;
  backgroundDownloadError: string | null;
}): SpeechReadinessState {
  const enabled = params.dictation.enabled;
  if (!enabled) {
    return {
      enabled: false,
      available: false,
      reasonCode: "disabled",
      message: "Voice features are disabled in daemon config.",
      retryable: false,
      missingModelIds: [],
    };
  }

  if (params.missingLocalModelIds.length > 0) {
    const missingModelIds = [...params.missingLocalModelIds];
    if (params.backgroundDownloadInProgress) {
      return {
        enabled: true,
        available: false,
        reasonCode: "model_download_in_progress",
        message: `Voice features are unavailable while models download in the background (${joinModelIds(missingModelIds)}).`,
        retryable: true,
        missingModelIds,
      };
    }
    if (params.backgroundDownloadError) {
      return {
        enabled: true,
        available: false,
        reasonCode: "model_download_failed",
        message: `Voice features are unavailable: model download failed (${params.backgroundDownloadError}).`,
        retryable: false,
        missingModelIds,
      };
    }
    return {
      enabled: true,
      available: false,
      reasonCode: "models_missing",
      message: `Voice features are unavailable: missing local models (${joinModelIds(missingModelIds)}).`,
      retryable: true,
      missingModelIds,
    };
  }

  return {
    enabled: true,
    available: true,
    reasonCode: "ready",
    message: "Voice features are ready.",
    retryable: false,
    missingModelIds: [],
  };
}

function describeRequestedDictationProvider(providers: RequestedSpeechProviders): {
  provider: string;
  enabled: boolean;
  explicit: boolean;
} {
  return {
    provider: providers.dictationStt.provider,
    enabled: providers.dictationStt.enabled !== false,
    explicit: providers.dictationStt.explicit,
  };
}

export interface SpeechService {
  resolveDictationStt: () => SpeechToTextProvider | null;
  resolveDictationSttLanguage: () => string;
  getReadiness: () => SpeechReadinessSnapshot;
  onReadinessChange: (listener: (snapshot: SpeechReadinessSnapshot) => void) => () => void;
  start: () => void;
  stop: () => Promise<void>;
  ready: Promise<void>;
}

type OpenAiSpeechRuntime = typeof import("./providers/openai/runtime.js");

/** What the runtime loads and installs; tests pass fakes instead of mocking the modules. */
export interface SpeechServiceDependencies {
  initializeLocalSpeechServices: typeof initializeLocalSpeechServices;
  ensureLocalSpeechModels: typeof ensureLocalSpeechModels;
  listMissingLocalSpeechModels: typeof listMissingLocalSpeechModels;
  /** Imports the OpenAI runtime, which loads the `openai` SDK. */
  loadOpenAiSpeechRuntime: () => Promise<
    Pick<OpenAiSpeechRuntime, "initializeOpenAiSpeechServices">
  >;
}

const defaultSpeechServiceDependencies: SpeechServiceDependencies = {
  initializeLocalSpeechServices,
  ensureLocalSpeechModels,
  listMissingLocalSpeechModels,
  loadOpenAiSpeechRuntime: () => import("./providers/openai/runtime.js"),
};

export function createSpeechService(params: {
  logger: Logger;
  openaiConfig?: PaseoOpenAIConfig;
  speechConfig?: PaseoSpeechConfig;
  deps?: Partial<SpeechServiceDependencies>;
}): SpeechService {
  const deps: SpeechServiceDependencies = { ...defaultSpeechServiceDependencies, ...params.deps };
  const logger = params.logger.child({ module: "speech-runtime" });
  const speechConfig = params.speechConfig ?? null;
  const openaiConfig = params.openaiConfig;
  const providers = resolveRequestedSpeechProviders(speechConfig);
  const requestedProviders = { dictationStt: describeRequestedDictationProvider(providers) };

  validateOpenAiCredentialRequirements({
    providers,
    openaiConfig,
    logger,
  });

  logger.info(
    {
      requestedProviders,
      availability: {
        openai: getOpenAiSpeechAvailability(openaiConfig),
      },
    },
    "Speech provider reconciliation started",
  );

  let dictationSttService: SpeechToTextProvider | null = null;
  let localModelConfig: {
    modelsDir: string;
    defaultModelIds: LocalSpeechModelId[];
  } | null = null;
  let localCleanup = () => {};

  let missingLocalModelIds: LocalSpeechModelId[] = [];
  let backgroundDownloadInProgress = false;
  let backgroundDownloadAbortController: AbortController | null = null;
  let backgroundDownloadPromise: Promise<void> | null = null;
  let backgroundDownloadError: string | null = null;
  let stopped = false;
  let modelsWatcher: FSWatcher | null = null;
  let recheckInFlight: Promise<void> | null = null;
  let recheckQueued = false;
  let reconcileInFlight: Promise<void> | null = null;
  const readinessListeners = new Set<(snapshot: SpeechReadinessSnapshot) => void>();
  let lastReadinessFingerprint: string | null = null;
  let lastPublishedReadinessSnapshot: SpeechReadinessSnapshot | null = null;
  let started = false;
  let readySettled = false;
  let resolveReady!: () => void;
  let rejectReady!: (error: unknown) => void;
  const ready = new Promise<void>((resolve, reject) => {
    resolveReady = resolve;
    rejectReady = reject;
  });

  const computeReadinessSnapshot = (): SpeechReadinessSnapshot => {
    const dictation = buildDictationReadiness({
      providers,
      dictationSttService,
    });
    const voiceFeature = buildVoiceFeatureReadiness({
      dictation,
      missingLocalModelIds,
      backgroundDownloadInProgress,
      backgroundDownloadError,
    });
    return {
      generatedAt: new Date().toISOString(),
      requiredLocalModelIds: localModelConfig?.defaultModelIds ?? [],
      missingLocalModelIds: [...missingLocalModelIds],
      download: {
        inProgress: backgroundDownloadInProgress,
        error: backgroundDownloadError,
      },
      dictation: {
        ...dictation,
      },
      voiceFeature: {
        ...voiceFeature,
      },
    };
  };

  const readinessFingerprint = (snapshot: SpeechReadinessSnapshot): string =>
    JSON.stringify({
      ...snapshot,
      generatedAt: "",
    });

  const publishReadinessIfChanged = (): void => {
    const snapshot = computeReadinessSnapshot();
    const fingerprint = readinessFingerprint(snapshot);
    if (fingerprint === lastReadinessFingerprint) {
      return;
    }
    lastReadinessFingerprint = fingerprint;
    lastPublishedReadinessSnapshot = snapshot;
    for (const listener of readinessListeners) {
      try {
        listener(snapshot);
      } catch (error) {
        logger.warn({ err: error }, "Speech readiness listener threw an error");
      }
    }
  };

  const subscribeSpeechReadiness = (
    listener: (snapshot: SpeechReadinessSnapshot) => void,
  ): (() => void) => {
    readinessListeners.add(listener);
    const snapshot = lastPublishedReadinessSnapshot ?? computeReadinessSnapshot();
    if (!lastPublishedReadinessSnapshot) {
      lastPublishedReadinessSnapshot = snapshot;
      lastReadinessFingerprint = readinessFingerprint(snapshot);
    }
    try {
      listener(snapshot);
    } catch (error) {
      logger.warn({ err: error }, "Speech readiness listener threw an error during subscribe");
    }
    return () => {
      readinessListeners.delete(listener);
    };
  };

  const refreshMissingLocalModels = async (): Promise<void> => {
    missingLocalModelIds = localModelConfig
      ? await deps.listMissingLocalSpeechModels({
          modelsDir: localModelConfig.modelsDir,
          modelIds: localModelConfig.defaultModelIds,
        })
      : [];
  };

  // The OpenAI runtime loads the `openai` SDK, so import it only when OpenAI
  // dictation is configured. start() runs right after the daemon listens, so
  // the SDK is loaded before the first dictation, not during it.
  const resolveDictationStt = async (
    localDictationStt: SpeechToTextProvider | null,
  ): Promise<SpeechToTextProvider | null> => {
    if (localDictationStt || !isOpenAiDictationConfigured({ providers, openaiConfig })) {
      return localDictationStt;
    }
    const { initializeOpenAiSpeechServices } = await deps.loadOpenAiSpeechRuntime();
    return initializeOpenAiSpeechServices({
      providers,
      openaiConfig,
      existingDictationSttService: null,
      logger,
    });
  };

  const reconcileServices = async (): Promise<void> => {
    const nextLocalSpeech = await deps.initializeLocalSpeechServices({
      providers,
      speechConfig,
      logger,
    });
    const nextOpenAiSpeech = await resolveDictationStt(nextLocalSpeech.dictationSttService);

    const previousLocalCleanup = localCleanup;
    dictationSttService = nextOpenAiSpeech;
    localModelConfig = nextLocalSpeech.localModelConfig;
    localCleanup = nextLocalSpeech.cleanup;
    previousLocalCleanup();

    await refreshMissingLocalModels();

    const effectiveProviders = {
      dictationStt: dictationSttService?.id ?? "unavailable",
    };
    const unavailableFeatures =
      providers.dictationStt.enabled !== false && !dictationSttService ? ["dictation.stt"] : [];

    if (unavailableFeatures.length > 0) {
      logger.warn(
        {
          requestedProviders,
          effectiveProviders,
          unavailableFeatures,
          missingLocalModelIds,
        },
        "Speech provider reconciliation completed with unavailable features",
      );
    } else {
      logger.info(
        {
          requestedProviders,
          effectiveProviders,
        },
        "Speech provider reconciliation completed",
      );
    }
  };

  const runReconcile = async (): Promise<void> => {
    if (reconcileInFlight) {
      await reconcileInFlight;
      publishReadinessIfChanged();
      return;
    }
    reconcileInFlight = reconcileServices().finally(() => {
      reconcileInFlight = null;
    });
    await reconcileInFlight;
    publishReadinessIfChanged();
  };

  const startBackgroundDownload = (): void => {
    if (stopped || backgroundDownloadInProgress) {
      return;
    }
    const modelsDir = localModelConfig?.modelsDir ?? null;
    const modelIds = [...missingLocalModelIds];
    if (!modelsDir || modelIds.length === 0) {
      return;
    }

    backgroundDownloadInProgress = true;
    backgroundDownloadError = null;
    publishReadinessIfChanged();

    logger.info(
      {
        modelsDir,
        modelIds,
      },
      "Starting background download for missing local speech models",
    );

    const abortController = new AbortController();
    backgroundDownloadAbortController = abortController;
    backgroundDownloadPromise = (async () => {
      try {
        await deps.ensureLocalSpeechModels({
          modelsDir,
          modelIds,
          logger,
          signal: abortController.signal,
        });
        await runReconcile();
        backgroundDownloadError = null;
      } catch (error) {
        backgroundDownloadError = error instanceof Error ? error.message : String(error);
        publishReadinessIfChanged();
        logger.error(
          {
            err: error,
            modelIds,
          },
          "Background local speech model download failed",
        );
      } finally {
        backgroundDownloadAbortController = null;
        backgroundDownloadInProgress = false;
        await refreshMissingLocalModels().catch((error) => {
          logger.warn({ err: error }, "Failed to refresh local speech model status after download");
        });
        publishReadinessIfChanged();
        updateModelsWatcher();
      }
    })();
  };

  // No polling: while dictation is unavailable, the runtime rechecks when the
  // models directory changes (a download or a pack install renames a model
  // directory into it), when a background download ends, and when a client asks
  // for readiness (a dictation start or a new connection).

  /** Local dictation is enabled but not ready yet (models missing or not loaded). */
  const isWaitingForLocalModels = (snapshot: SpeechReadinessSnapshot): boolean =>
    started &&
    !stopped &&
    localModelConfig !== null &&
    snapshot.dictation.enabled &&
    (!snapshot.dictation.available || !snapshot.voiceFeature.available);

  const runRecheck = async (): Promise<void> => {
    try {
      await refreshMissingLocalModels();
      const snapshot = computeReadinessSnapshot();
      if (
        snapshot.dictation.enabled &&
        !snapshot.dictation.available &&
        missingLocalModelIds.length === 0 &&
        !backgroundDownloadInProgress
      ) {
        await runReconcile();
      }

      if (
        missingLocalModelIds.length > 0 &&
        !backgroundDownloadInProgress &&
        !backgroundDownloadError
      ) {
        startBackgroundDownload();
      }
    } catch (error) {
      logger.warn({ err: error }, "Speech runtime recheck failed");
    } finally {
      publishReadinessIfChanged();
    }
  };

  /**
   * Rechecks model files and services. Calls that arrive during a recheck
   * collapse into one more run when `queueIfBusy` is set (a file change may
   * have landed after the running check read the directory).
   */
  const requestRecheck = (options: { queueIfBusy: boolean }): void => {
    if (stopped) {
      return;
    }
    if (recheckInFlight) {
      recheckQueued ||= options.queueIfBusy;
      return;
    }
    recheckInFlight = runRecheck().finally(() => {
      recheckInFlight = null;
      if (recheckQueued && !stopped) {
        recheckQueued = false;
        requestRecheck({ queueIfBusy: false });
        return;
      }
      updateModelsWatcher();
    });
  };

  const closeModelsWatcher = (): void => {
    modelsWatcher?.close();
    modelsWatcher = null;
  };

  /** Watches the models directory only while speech waits for models. */
  const updateModelsWatcher = (): void => {
    const modelsDir = localModelConfig?.modelsDir ?? null;
    if (!modelsDir || !isWaitingForLocalModels(computeReadinessSnapshot())) {
      closeModelsWatcher();
      return;
    }
    if (modelsWatcher) {
      return;
    }
    try {
      mkdirSync(modelsDir, { recursive: true });
      const watcher = watch(modelsDir, { recursive: true }, () => {
        requestRecheck({ queueIfBusy: true });
      });
      watcher.on("error", (error) => {
        logger.warn(
          { err: error, modelsDir },
          "Speech models watcher failed; rechecking when clients ask for readiness",
        );
        if (modelsWatcher === watcher) {
          closeModelsWatcher();
        }
      });
      modelsWatcher = watcher;
    } catch (error) {
      logger.warn(
        { err: error, modelsDir },
        "Could not watch the speech models directory; rechecking when clients ask for readiness",
      );
    }
  };

  const start = (): void => {
    if (started || stopped) {
      return;
    }
    started = true;
    void (async () => {
      try {
        await runReconcile();
        const snapshot = computeReadinessSnapshot();
        if (
          snapshot.voiceFeature.enabled &&
          !snapshot.voiceFeature.available &&
          missingLocalModelIds.length > 0
        ) {
          startBackgroundDownload();
        }
        updateModelsWatcher();
        if (!readySettled) {
          readySettled = true;
          resolveReady();
        }
      } catch (error) {
        if (!readySettled) {
          readySettled = true;
          rejectReady(error);
        }
        logger.error({ err: error }, "Speech runtime failed during initial reconcile");
      }
    })();
  };

  const stop = async (): Promise<void> => {
    stopped = true;
    closeModelsWatcher();
    localCleanup();
    backgroundDownloadAbortController?.abort();
    await backgroundDownloadPromise?.catch(() => undefined);
    backgroundDownloadPromise = null;
  };

  return {
    resolveDictationStt: () => dictationSttService,
    resolveDictationSttLanguage: () => speechConfig?.sttLanguages?.dictation ?? "en",
    getReadiness: () => {
      const snapshot = lastPublishedReadinessSnapshot ?? computeReadinessSnapshot();
      // After the initial reconcile, so a hello during start-up does not race it.
      if (readySettled && !snapshot.download.inProgress && isWaitingForLocalModels(snapshot)) {
        requestRecheck({ queueIfBusy: false });
      }
      return snapshot;
    },
    onReadinessChange: subscribeSpeechReadiness,
    start,
    stop,
    ready,
  };
}
