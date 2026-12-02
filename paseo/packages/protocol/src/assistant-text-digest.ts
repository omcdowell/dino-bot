/**
 * A short fingerprint of a reply's full text. The daemon sends it on `turn_completed` so the app
 * can check that the text it assembled from streamed deltas is the text the daemon stored, without
 * sending the text twice. Both sides must compute it with this function.
 *
 * Leading whitespace is left out: the app does not open a reply on a whitespace-only first delta,
 * and leading whitespace renders as nothing, so it is not part of the text the reader sees.
 */
export interface AssistantTextDigest {
  /** Message id of the reply the digest covers, when the provider gives one. */
  messageId?: string;
  /**
   * The digest covers the reply's text from the row at this seq of this timeline epoch on: the
   * reply's first row, or the first row of the daemon's store window when the reply began before
   * it. The app compares its text from the same row, by the row offsets it keeps, so a window
   * that begins mid-reply is still checked. Daemons before text-integrity-2 omit both, and the
   * digest then covers the whole reply.
   */
  seqStart?: number;
  epoch?: string;
  /** Length in UTF-16 code units, leading whitespace left out. */
  length: number;
  /** FNV-1a 32-bit over the UTF-16 code units, as 8 lowercase hex digits. */
  hash: string;
}

export function digestAssistantText(fullText: string): { length: number; hash: string } {
  const text = fullText.trimStart();
  let hash = 0x811c9dc5;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return { length: text.length, hash: (hash >>> 0).toString(16).padStart(8, "0") };
}
