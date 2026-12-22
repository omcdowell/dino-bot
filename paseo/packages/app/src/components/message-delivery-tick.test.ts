import { describe, expect, it } from "vitest";
import type { AgentCapabilityFlags } from "@getpaseo/protocol/agent-types";
import { resolveRewindMenuItems } from "./rewind/use-rewind-capabilities";
import type { DeliveryState } from "./delivery-tick";
import { resolveUserMessageRowLayout, type UserMessageRowLayout } from "./message-meta";

const REWIND_CAPABILITIES: AgentCapabilityFlags = {
  supportsStreaming: true,
  supportsSessionPersistence: true,
  supportsDynamicModes: false,
  supportsMcpServers: false,
  supportsReasoningStream: false,
  supportsToolInvocations: true,
  supportsRewindConversation: true,
};

/** The layout UserMessage draws for these props (message.tsx passes the same inputs). */
function layout(props: {
  message: string;
  isPending: boolean;
  deliveryState: DeliveryState | undefined;
  deliveryMeta?: string;
  messageId?: string;
  capabilities?: AgentCapabilityFlags;
}): UserMessageRowLayout {
  return resolveUserMessageRowLayout({
    isPending: props.isPending,
    hasText: props.message.trim().length > 0,
    hasDeliveryState: props.deliveryState !== undefined,
    hasDeliveryMeta: Boolean(props.deliveryMeta),
    canRewind: resolveRewindMenuItems(props.capabilities).length > 0,
    hasMessageId: Boolean(props.messageId),
  });
}

/** The trailing row's slots, left to right, as UserMessage draws them. */
function trailingSlots(row: UserMessageRowLayout) {
  if (!row.trailingRow) throw new Error("no trailing row");
  const slots = ["time"];
  if (row.tick === "trailing-row") slots.push("tick");
  if (row.trailingRow.rewind !== "none") slots.push("rewind");
  slots.push("copy");
  return slots;
}

describe("UserMessage delivery tick", () => {
  // A pending text bubble used to carry its tick in an extra row inside the bubble, so it shrank
  // when the canonical echo settled it and the tick moved to the trailing row. One place for the
  // tick in every state keeps the bubble one height.
  it.each(["clock", "single", "queued", "taken"] as const)(
    "puts a pending %s tick in the trailing row, where the settled tick goes",
    (state) => {
      const pending = layout({ message: "hello", isPending: true, deliveryState: state });
      expect(pending.tick).toBe("trailing-row");

      const settled = layout({ message: "hello", isPending: false, deliveryState: state });
      expect(settled.tick).toBe("trailing-row");
    },
  );

  // A pending row has no message id yet, so it cannot offer rewind; the settled row can. Without
  // a reserved rewind slot the tick sat ~30 px further right while pending and jumped when the
  // echo arrived. Same slots in the same order, pending and settled: the tick does not move.
  it("gives the trailing row the same slots pending and settled, so the tick does not move", () => {
    const pending = layout({
      message: "hello",
      isPending: true,
      deliveryState: "single",
      capabilities: REWIND_CAPABILITIES,
    });
    const settled = layout({
      message: "hello",
      isPending: false,
      deliveryState: "taken",
      messageId: "m1",
      capabilities: REWIND_CAPABILITIES,
    });
    expect(trailingSlots(pending)).toEqual(["time", "tick", "rewind", "copy"]);
    expect(trailingSlots(settled)).toEqual(trailingSlots(pending));
    // The reserved slot is not something to press: the menu comes with the id.
    expect(pending.trailingRow?.rewind).toBe("placeholder");
    expect(settled.trailingRow?.rewind).toBe("menu");
  });

  it("reserves no rewind slot for an agent that cannot rewind", () => {
    const pending = layout({ message: "hello", isPending: true, deliveryState: "single" });
    expect(trailingSlots(pending)).toEqual(["time", "tick", "copy"]);
  });

  it("shows the delivery meta in the time's place while pending, and hides rewind and copy", () => {
    const pending = layout({
      message: "hello",
      isPending: true,
      deliveryState: "clock",
      deliveryMeta: "Will send when connected",
      capabilities: REWIND_CAPABILITIES,
    });
    expect(pending.trailingRow).toEqual({
      time: "delivery-meta",
      timeVisible: true,
      rewind: "placeholder",
      actionsVisible: false,
    });
    const settled = layout({
      message: "hello",
      isPending: false,
      deliveryState: "taken",
      deliveryMeta: "Will send when connected",
      messageId: "m1",
      capabilities: REWIND_CAPABILITIES,
    });
    expect(settled.trailingRow).toEqual({
      time: "timestamp",
      timeVisible: true,
      rewind: "menu",
      actionsVisible: true,
    });
  });

  it("keeps the tick in the bubble for a pending message with no text, which has no trailing row", () => {
    const pending = layout({ message: "", isPending: true, deliveryState: "clock" });
    expect(pending.trailingRow).toBeNull();
    expect(pending.tick).toBe("bubble");
  });
});
