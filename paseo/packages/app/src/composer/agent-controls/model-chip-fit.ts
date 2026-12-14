/** The phone model chip's thinking-label fit (ComposerModelChipView `thinkingFit="when-room"`). */
export interface ThinkingFitState {
  key: string | null;
  labels: number;
  model: number;
  thinking: number;
  /** The labels' width when they were found too narrow for both; null: both shown. */
  roomWhenHidden: number | null;
}

/** The gap between the model name and the thinking label (theme.spacing[1]). */
export const THINKING_FIT_GAP = 4;

/**
 * How far the measured room may fall short of the measured need and still count as a fit. React
 * Native Web's onLayout reports `offsetWidth`, rounded to whole pixels, so each of the three widths
 * (the labels' room, the model name, the thinking label) can be off by half a pixel: up to 1.5 px
 * together. Less hid a label that fits ("GPT 6.3 Astra Persistent": 157.39 px of room, read as 157,
 * against 88 + 4 + 66 = 158).
 */
export const THINKING_FIT_SLACK = 1.5;

export function emptyThinkingFit(key: string | null): ThinkingFitState {
  return { key, labels: 0, model: 0, thinking: 0, roomWhenHidden: null };
}

/**
 * The fit after a new measurement. While both labels are drawn, the labels' own width is the room
 * the row gives them (they shrink to it); once hidden, the room seen then decides.
 */
export function nextThinkingFit(
  prev: ThinkingFitState,
  patch: Partial<ThinkingFitState>,
): ThinkingFitState {
  const next = { ...prev, ...patch };
  const need = next.model + THINKING_FIT_GAP + next.thinking;
  if (next.roomWhenHidden === null) {
    if (
      next.labels > 0 &&
      next.model > 0 &&
      next.thinking > 0 &&
      next.labels + THINKING_FIT_SLACK < need
    ) {
      next.roomWhenHidden = next.labels;
    }
  } else if (need <= next.roomWhenHidden + THINKING_FIT_SLACK) {
    next.roomWhenHidden = null;
  }
  return next;
}
