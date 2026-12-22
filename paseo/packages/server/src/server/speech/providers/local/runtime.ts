import type { Logger } from "pino";
import { hasPackage, ensurePack } from "../../../packs.js";

import type { PaseoSpeechConfig } from "../../../bootstrap.js";
import type { SpeechToTextProvider } from "../../speech-provider.js";
import type { RequestedSpeechProviders } from "../../speech-types.js";
import {
  DEFAULT_LOCAL_STT_MODEL,
  LocalSttModelIdSchema,
  type LocalSpeechModelId,
  type LocalSttModelId,
} from "./models.js";
import { LocalSpeechWorkerClient, WorkerBackedSpeechToTextProvider } from "./worker-client.js";

interface LocalSpeechAvailability {
  configured: boolean;
  modelsDir: string | null;
}

export interface InitializedLocalSpeech {
  dictationSttService: SpeechToTextProvider | null;
  localModelConfig: {
    modelsDir: string;
    defaultModelIds: LocalSpeechModelId[];
  } | null;
  availability: LocalSpeechAvailability;
  cleanup: () => void;
}

function resolveDictationLocalSttModel(speechConfig: PaseoSpeechConfig | null): LocalSttModelId {
  return LocalSttModelIdSchema.parse(
    speechConfig?.local?.models.dictationStt ?? DEFAULT_LOCAL_STT_MODEL,
  );
}

export function getLocalSpeechAvailability(
  speechConfig: PaseoSpeechConfig | null,
): LocalSpeechAvailability {
  const localConfig = speechConfig?.local ?? null;
  return {
    configured: Boolean(localConfig),
    modelsDir: localConfig?.modelsDir ?? null,
  };
}

function isLocalProviderEnabled(provider: { enabled?: boolean; provider: string }): boolean {
  return provider.enabled !== false && provider.provider === "local";
}

export async function initializeLocalSpeechServices(params: {
  providers: RequestedSpeechProviders;
  speechConfig: PaseoSpeechConfig | null;
  logger: Logger;
}): Promise<InitializedLocalSpeech> {
  const { providers, logger, speechConfig } = params;
  const localConfig = speechConfig?.local ?? null;
  const dictationSttModel = resolveDictationLocalSttModel(speechConfig);
  const wantsLocalDictation = isLocalProviderEnabled(providers.dictationStt);
  const requiredLocalModelIds: LocalSpeechModelId[] = wantsLocalDictation
    ? [dictationSttModel]
    : [];

  if (wantsLocalDictation && !localConfig) {
    logger.warn(
      { configured: false },
      "Local dictation STT selected but local provider config is missing; dictation STT will be unavailable",
    );
  }

  if (localConfig && wantsLocalDictation) {
    // The speech engine (sherpa-onnx) is the voice pack; the first start with local dictation
    // fetches it (in the background of the daemon start, like the models). A failed fetch leaves
    // dictation unavailable with its reason in the log; chat is not affected.
    await ensurePack("voice", { present: () => hasPackage("sherpa-onnx-node") }).catch(
      (error: unknown) => {
        logger.warn({ err: error }, "Voice pack unavailable; local speech stays off");
      },
    );
  }

  const workerClient =
    localConfig && wantsLocalDictation
      ? new LocalSpeechWorkerClient({
          logger,
          config: { modelsDir: localConfig.modelsDir, dictationSttModel },
        })
      : null;

  return {
    dictationSttService: workerClient
      ? new WorkerBackedSpeechToTextProvider(workerClient, "dictationStt")
      : null,
    localModelConfig: localConfig
      ? {
          modelsDir: localConfig.modelsDir,
          defaultModelIds: requiredLocalModelIds,
        }
      : null,
    availability: getLocalSpeechAvailability(speechConfig),
    cleanup: () => {
      workerClient?.shutdown();
    },
  };
}
