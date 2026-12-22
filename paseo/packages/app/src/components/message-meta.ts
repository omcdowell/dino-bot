/**
 * Visibility rules for the metadata shown under chat bubbles (timestamps,
 * delivery ticks, turn duration). Nothing here depends on hover: the metadata
 * is always on screen so it can be read at a glance on desktop/web too.
 */

/**
 * The settled parts of the row under a user bubble (timestamp, rewind, copy).
 * A pending bubble shows its clock/tick in that row, where the settled tick
 * goes; the settled parts keep their space but stay hidden until it settles.
 */
export function isUserMessageTrailingRowVisible(input: {
  isPending: boolean;
  hasText: boolean;
}): boolean {
  return !input.isPending && input.hasText;
}

/** What the rewind slot of a user message's trailing row holds. */
export type UserMessageRewindSlot =
  /** The rewind menu: the message has an id and the agent can rewind. */
  | "menu"
  /** The menu's box, empty and not touchable: pending (no id yet), and the agent can rewind. */
  | "placeholder"
  /** Nothing: the agent cannot rewind. */
  | "none";

export interface UserMessageRowLayout {
  /**
   * Where the delivery tick is drawn. A message with text has it in the trailing row in every
   * state, where the settled tick goes, so the bubble is one height pending and settled. A
   * message with no text has no trailing row: a pending one keeps its tick in the bubble.
   */
  tick: "trailing-row" | "bubble" | "none";
  /** The row under a bubble with text, left to right: time, tick, rewind, copy. Null without text. */
  trailingRow: {
    /** Pending with a delivery meta (time written, retry reason): that meta takes the time's place. */
    time: "timestamp" | "delivery-meta";
    timeVisible: boolean;
    rewind: UserMessageRewindSlot;
    /** Rewind and copy keep their space while pending; visible and touchable once settled. */
    actionsVisible: boolean;
  } | null;
}

/**
 * The layout of a user message's delivery tick and trailing row. UserMessage draws exactly this,
 * so nothing in the row moves when the canonical echo settles a pending message: the slots are
 * the same pending and settled, only what is visible changes.
 */
export function resolveUserMessageRowLayout(input: {
  isPending: boolean;
  hasText: boolean;
  hasDeliveryState: boolean;
  hasDeliveryMeta: boolean;
  /** The agent offers at least one rewind mode. */
  canRewind: boolean;
  hasMessageId: boolean;
}): UserMessageRowLayout {
  const { isPending, hasText, hasDeliveryState } = input;
  if (!hasText) {
    return { tick: isPending && hasDeliveryState ? "bubble" : "none", trailingRow: null };
  }
  const settledPartsVisible = isUserMessageTrailingRowVisible({ isPending, hasText });
  const showsMeta = isPending && input.hasDeliveryMeta;
  let rewind: UserMessageRewindSlot = "none";
  if (input.canRewind) rewind = input.hasMessageId ? "menu" : "placeholder";
  return {
    tick: hasDeliveryState ? "trailing-row" : "none",
    trailingRow: {
      time: showsMeta ? "delivery-meta" : "timestamp",
      timeVisible: settledPartsVisible || showsMeta,
      rewind,
      actionsVisible: settledPartsVisible,
    },
  };
}

export interface AssistantFooterLabels {
  /** Text to render. */
  label: string;
  /** Text used to reserve width so the footer never jumps. */
  sizer: string;
  /** Whether tapping swaps between duration and end time. */
  canSwap: boolean;
}

/**
 * Labels for the assistant turn footer.
 *
 * - `showBoth` (desktop/web): duration and end time are shown together, so
 *   nothing is hidden behind hover.
 * - otherwise (phone): duration is shown and a tap reveals the end time.
 */
export function resolveAssistantFooterLabels(input: {
  durationLabel: string;
  timestampLabel: string;
  showBoth: boolean;
  revealTimestamp: boolean;
}): AssistantFooterLabels {
  const { durationLabel, timestampLabel, showBoth, revealTimestamp } = input;
  const primary = durationLabel || timestampLabel;
  const hasBoth = Boolean(durationLabel && timestampLabel);
  if (!hasBoth) {
    return { label: primary, sizer: primary, canSwap: false };
  }
  if (showBoth) {
    const combined = `${durationLabel} · ${timestampLabel}`;
    return { label: combined, sizer: combined, canSwap: false };
  }
  return {
    label: revealTimestamp ? timestampLabel : durationLabel,
    sizer: durationLabel.length >= timestampLabel.length ? durationLabel : timestampLabel,
    canSwap: true,
  };
}
