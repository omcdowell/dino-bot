import { describe, expect, it } from "vitest";
import { digestAssistantText } from "@getpaseo/protocol/assistant-text-digest";
import type { StreamItem } from "@/types/stream";
import { findAssistantTextMismatch } from "./assistant-text-check";

const STORED = "- **Why not 2.5×:** …without rebuilding, also failed 3/5.\n\n- **Gaps:** 👩‍👩‍👧‍👦";

function reply(text: string, messageId = "a-1-0"): StreamItem {
  return { kind: "assistant_message", id: messageId, messageId, text, timestamp: new Date(0) };
}

describe("findAssistantTextMismatch: the app's reply against the daemon's digest", () => {
  it("agrees when the app holds the stored text", () => {
    const digest = { messageId: "a-1-0", ...digestAssistantText(STORED) };
    expect(findAssistantTextMismatch([reply("earlier", "a-0-0"), reply(STORED)], digest)).toBe(
      null,
    );
  });

  it("reports a reply that lost its last words", () => {
    const digest = { messageId: "a-1-0", ...digestAssistantText(STORED) };
    const held = STORED.replace(" also failed 3/5.", "");
    expect(findAssistantTextMismatch([reply(held)], digest)).toEqual({
      messageId: "a-1-0",
      held: digestAssistantText(held),
      stored: digestAssistantText(STORED),
    });
  });

  it("reports a reply with the same length but different text", () => {
    const digest = { messageId: "a-1-0", ...digestAssistantText(STORED) };
    expect(findAssistantTextMismatch([reply(STORED.replace("3/5", "5/3"))], digest)).not.toBe(null);
  });

  it("ignores leading whitespace the app never opens a reply on", () => {
    const digest = { messageId: "a-1-0", ...digestAssistantText(`\n\n${STORED}`) };
    expect(findAssistantTextMismatch([reply(STORED)], digest)).toBe(null);
  });

  it("has nothing to check when the app does not hold the reply", () => {
    const digest = { messageId: "a-9-0", ...digestAssistantText(STORED) };
    expect(findAssistantTextMismatch([reply("other text")], digest)).toBe(null);
  });

  it("checks the last reply when the provider gives no message id", () => {
    const digest = digestAssistantText(STORED);
    const items: StreamItem[] = [
      { kind: "assistant_message", id: "x", text: STORED, timestamp: new Date(0) },
      { kind: "assistant_message", id: "y", text: "short", timestamp: new Date(0) },
    ];
    expect(findAssistantTextMismatch(items, digest)).not.toBe(null);
  });
});
