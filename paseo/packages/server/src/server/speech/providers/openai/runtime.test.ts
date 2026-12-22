import pino from "pino";
import { describe, expect, test } from "vitest";

import { initializeOpenAiSpeechServices } from "./runtime.js";
import { OpenAISTT } from "./stt.js";

const providers = {
  dictationStt: { provider: "openai" as const, explicit: true },
  voiceTurnDetection: { provider: "local" as const, explicit: false, enabled: false },
  voiceStt: { provider: "local" as const, explicit: false, enabled: false },
  voiceTts: { provider: "local" as const, explicit: false, enabled: false },
};

describe("initializeOpenAiSpeechServices", () => {
  test("uses REST OpenAI STT for dictation", () => {
    const service = initializeOpenAiSpeechServices({
      providers,
      openaiConfig: { stt: { apiKey: "sk-test" } },
      existingDictationSttService: null,
      logger: pino({ level: "silent" }),
    });

    expect(service).toBeInstanceOf(OpenAISTT);
  });

  test("returns null when OpenAI dictation has no key", () => {
    const service = initializeOpenAiSpeechServices({
      providers,
      openaiConfig: undefined,
      existingDictationSttService: null,
      logger: pino({ level: "silent" }),
    });

    expect(service).toBeNull();
  });
});
