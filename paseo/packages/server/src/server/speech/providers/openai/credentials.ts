import type { Logger } from "pino";

import type { RequestedSpeechProviders } from "../../speech-types.js";
import type { OpenAiSpeechProviderConfig } from "./config.js";

// Kept apart from runtime.ts so the daemon can read the OpenAI speech settings
// without loading the `openai` SDK, which only users of OpenAI dictation need.

export interface OpenAiSpeechAvailability {
  dictationStt: boolean;
}

export function getOpenAiSpeechAvailability(
  openaiConfig: OpenAiSpeechProviderConfig | undefined,
): OpenAiSpeechAvailability {
  return {
    dictationStt: Boolean(openaiConfig?.stt?.apiKey),
  };
}

/** True when dictation is enabled, set to OpenAI, and has an API key. */
export function isOpenAiDictationConfigured(params: {
  providers: RequestedSpeechProviders;
  openaiConfig: OpenAiSpeechProviderConfig | undefined;
}): boolean {
  const { providers, openaiConfig } = params;
  return (
    providers.dictationStt.enabled !== false &&
    providers.dictationStt.provider === "openai" &&
    Boolean(openaiConfig?.stt?.apiKey)
  );
}

export function validateOpenAiCredentialRequirements(params: {
  providers: RequestedSpeechProviders;
  openaiConfig: OpenAiSpeechProviderConfig | undefined;
  logger: Logger;
}): void {
  const { providers, logger, openaiConfig } = params;
  if (
    providers.dictationStt.enabled !== false &&
    providers.dictationStt.provider === "openai" &&
    !openaiConfig?.stt?.apiKey
  ) {
    logger.warn(
      {
        requestedProviders: { dictationStt: providers.dictationStt.provider },
        missingOpenAiCredentialsFor: ["dictation.stt"],
      },
      "Invalid speech configuration: OpenAI provider selected but credentials are missing — speech features will be unavailable",
    );
  }
}
