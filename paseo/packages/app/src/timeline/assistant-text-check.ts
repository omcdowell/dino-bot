import {
  digestAssistantText,
  type AssistantTextDigest,
} from "@getpaseo/protocol/assistant-text-digest";
import { assistantTextOffsetAt, type AssistantMessageItem, type StreamItem } from "@/types/stream";

export interface AssistantTextMismatch {
  messageId: string | undefined;
  held: { length: number; hash: string };
  stored: { length: number; hash: string };
}

/**
 * Compare the reply the app holds with the daemon's digest of the stored reply. Returns the
 * mismatch, or null when they agree or the app does not hold that reply (nothing to check).
 *
 * A reply can span several items (tool rows split it). When the digest names `seqStart`, the
 * held text is every item of that message from the row at `seqStart` on, cut at the exact
 * offset each item recorded for its rows. If the app cannot place `seqStart` in an item's text,
 * it compares the whole item, so an unknown offset reads as a mismatch and refetches.
 */
export function findAssistantTextMismatch(
  items: readonly StreamItem[],
  digest: AssistantTextDigest,
): AssistantTextMismatch | null {
  const held = heldReplyText(items, digest);
  if (held === null) return null;
  const own = digestAssistantText(held);
  if (own.length === digest.length && own.hash === digest.hash) return null;
  return {
    messageId: digest.messageId,
    held: own,
    stored: { length: digest.length, hash: digest.hash },
  };
}

function heldReplyText(items: readonly StreamItem[], digest: AssistantTextDigest): string | null {
  const assistants = items.filter(
    (item): item is AssistantMessageItem => item.kind === "assistant_message",
  );
  const seqStart = digest.seqStart;
  if (seqStart === undefined || digest.messageId === undefined) {
    // COMPAT(assistantTextRows): added in v0.11.3, remove after 2027-03-01
    // Older daemons digest only the last stored entry of the reply.
    const last = assistants.findLast(
      (item) => digest.messageId === undefined || item.messageId === digest.messageId,
    );
    return last ? last.text : null;
  }
  const parts: string[] = [];
  for (const item of assistants) {
    if (item.messageId !== digest.messageId) continue;
    if (item.timelineCursor && item.timelineCursor.seq < seqStart) continue;
    const epoch = digest.epoch ?? item.timelineCursor?.epoch;
    const offset = epoch === undefined ? null : assistantTextOffsetAt(item, epoch, seqStart);
    parts.push(item.text.slice(offset ?? 0));
  }
  return parts.length > 0 ? parts.join("") : null;
}
