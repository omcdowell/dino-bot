import { readTextAsset } from "@/on-demand/text-asset";
import THINKING_TONE_ASSET from "./thinking-tone.pcm16.txt";

/** 16 kHz 16-bit mono PCM of the thinking tone, base64 in an asset read on first use (R6). */
export const THINKING_TONE_NATIVE_PCM_BYTES = 95_360;
export const THINKING_TONE_NATIVE_PCM_DURATION_MS = 2980.0;

let pcm16: Promise<Uint8Array<ArrayBuffer>> | null = null;

export function loadThinkingTonePcm16(): Promise<Uint8Array<ArrayBuffer>> {
  if (!pcm16) {
    pcm16 = readTextAsset(THINKING_TONE_ASSET).then((base64) =>
      Uint8Array.from(Buffer.from(base64.trim(), "base64")),
    );
    pcm16.catch(() => {
      pcm16 = null;
    });
  }
  return pcm16;
}
