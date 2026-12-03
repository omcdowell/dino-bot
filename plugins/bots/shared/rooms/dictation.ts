/**
 * The dictation marker on a room message (the same text the Paseo daemon puts on a dictated message
 * to an agent, packages/server/src/server/dictation-marker.ts): the bots reading it allow for
 * mis-transcribed words. The router reads the message without it, so @names and "task:" lines
 * route the same whether the owner typed or dictated them.
 */
export const DICTATION_MARKER = "[dictated] ";

export function markDictated(text: string, dictated: boolean | undefined): string {
  if (dictated !== true || text.trim().length === 0 || text.startsWith(DICTATION_MARKER)) return text;
  return `${DICTATION_MARKER}${text}`;
}

export function withoutDictationMarker(text: string): string {
  return text.startsWith(DICTATION_MARKER) ? text.slice(DICTATION_MARKER.length) : text;
}
