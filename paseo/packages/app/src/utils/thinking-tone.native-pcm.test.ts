import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  THINKING_TONE_NATIVE_PCM_BYTES,
  THINKING_TONE_NATIVE_PCM_DURATION_MS,
} from "./thinking-tone.native-pcm";

describe("thinking tone asset", () => {
  it("has the byte count and duration the voice runtime announces before loading it", () => {
    const base64 = readFileSync(join(__dirname, "thinking-tone.pcm16.txt"), "utf8").trim();
    const bytes = Buffer.from(base64, "base64").byteLength;
    expect(bytes).toBe(THINKING_TONE_NATIVE_PCM_BYTES);
    // 16 kHz, 16-bit mono.
    expect((bytes / 2 / 16_000) * 1000).toBe(THINKING_TONE_NATIVE_PCM_DURATION_MS);
  });
});
