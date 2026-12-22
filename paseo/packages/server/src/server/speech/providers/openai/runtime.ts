import type { Logger } from "pino";

import type { SpeechToTextProvider } from "../../speech-provider.js";
import type { RequestedSpeechProviders } from "../../speech-types.js";
import type { OpenAiSpeechProviderConfig } from "./config.js";
import { isOpenAiDictationConfigured } from "./credentials.js";
import { OpenAISTT } from "./stt.js";

/**
 * Returns the dictation STT provider to use: the local one when it exists,
 * otherwise the OpenAI cloud STT when dictation is set to OpenAI and a key is
 * configured, otherwise null.
 *
 * This module loads the `openai` SDK. The speech runtime imports it only when
 * OpenAI dictation is configured (see credentials.ts).
 */
export function initializeOpenAiSpeechServices(params: {
  providers: RequestedSpeechProviders;
  openaiConfig: OpenAiSpeechProviderConfig | undefined;
  existingDictationSttService: SpeechToTextProvider | null;
  logger: Logger;
}): SpeechToTextProvider | null {
  const { providers, openaiConfig, existingDictationSttService, logger } = params;
  if (existingDictationSttService) {
    return existingDictationSttService;
  }
  const apiKey = openaiConfig?.stt?.apiKey;
  if (!apiKey || !isOpenAiDictationConfigured({ providers, openaiConfig })) {
    return null;
  }
  logger.info("OpenAI speech provider initialized");
  const { apiKey: _sttApiKey, ...sttConfig } = openaiConfig?.stt ?? {};
  return new OpenAISTT({ apiKey, ...sttConfig }, logger);
}
