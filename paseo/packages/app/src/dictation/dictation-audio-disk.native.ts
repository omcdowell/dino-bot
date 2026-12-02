import * as FileSystem from "expo-file-system/legacy";
import type { DictationAudioDisk } from "./dictation-audio-disk";

export type { DictationAudioDisk } from "./dictation-audio-disk";
export { createMemoryDictationAudioDisk } from "./dictation-audio-disk";

/**
 * Captured dictation audio on the phone: one file per dictation in the documents directory (not
 * the cache, which iOS may purge), base64 segments one per line. Written whole when the
 * recording stops or the app goes to the background; deleted once the text has landed.
 */
const DIRECTORY = `${FileSystem.documentDirectory ?? ""}paseo-dictations/`;

let ready: Promise<void> | null = null;

function ensureDirectory(): Promise<void> {
  ready ??= FileSystem.makeDirectoryAsync(DIRECTORY, { intermediates: true }).catch(() => {});
  return ready;
}

function fileUri(dictationId: string): string {
  return `${DIRECTORY}${dictationId.replace(/[^A-Za-z0-9_-]/g, "_")}.txt`;
}

export const dictationAudioDisk: DictationAudioDisk = {
  available: Boolean(FileSystem.documentDirectory),
  async save(dictationId, segments) {
    await ensureDirectory();
    await FileSystem.writeAsStringAsync(fileUri(dictationId), segments.join("\n"));
  },
  async load(dictationId) {
    const uri = fileUri(dictationId);
    const info = await FileSystem.getInfoAsync(uri);
    if (!info.exists) return null;
    const text = await FileSystem.readAsStringAsync(uri);
    return text.length > 0 ? text.split("\n") : null;
  },
  async remove(dictationId) {
    await FileSystem.deleteAsync(fileUri(dictationId), { idempotent: true });
  },
};
