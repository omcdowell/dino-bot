/**
 * Pure rules for the composer's swipe-down-to-dismiss gesture (13 Oct: "swiping down on the text
 * input box doesnt close the keyboard"; 3 Dec: dragging a selection down across lines swiped the
 * box away instead).
 *
 * The decision is by intent, not by a timer:
 * - Selecting text (a selection exists, or the selection moved during this touch: long-press caret
 *   loupe, selection handle drag) never dismisses, however fast the finger moves.
 * - A touch that starts on the text belongs to the text (caret, native scrolling of a long draft)
 *   unless it is a fast flick down: only that dismisses.
 * - A touch that starts on the rest of the box (button row, padding, attachments) dismisses on an
 *   ordinary downward swipe.
 */

/** Minimum downward travel (points) before any swipe counts; ignores taps and jitter. */
export const SWIPE_MIN_DY = 20;
/** Downward speed (points/ms) a swipe on the box outside the text needs. */
export const CHROME_SWIPE_MIN_VY = 0.3;
/**
 * Downward speed (points/ms) a swipe that starts on the text needs: a flick, the same speed the
 * chat history uses for its flick-to-dismiss (agent-stream/scroll-keyboard-dismiss).
 */
export const TEXT_FLICK_MIN_VY = 1.5;

/** The PanResponder gesture fields the rule reads (dx/dy in points, vy in points/ms). */
export interface SwipeGesture {
  dx: number;
  dy: number;
  vy: number;
}

export interface SwipeIntent {
  /** The touch started on the text input itself (not the button row or padding). */
  startedOnText: boolean;
  /** The user is selecting text in this touch (see SelectionIntentTracker). */
  selecting: boolean;
}

export function isComposerDismissSwipe(gesture: SwipeGesture, intent: SwipeIntent): boolean {
  if (intent.selecting) {
    return false;
  }
  const isDownward = gesture.dy > SWIPE_MIN_DY && gesture.dy > 2 * Math.abs(gesture.dx);
  if (!isDownward) {
    return false;
  }
  const minVy = intent.startedOnText ? TEXT_FLICK_MIN_VY : CHROME_SWIPE_MIN_VY;
  return gesture.vy >= minVy;
}

export interface TextSelection {
  start: number;
  end: number;
}

/**
 * Tracks whether the current touch is a text selection, from the input's own selection-change
 * events: a non-collapsed selection is active (handles showing, handle drags), or the selection
 * moved while this touch is down (long-press caret drag, a selection being extended).
 */
export class SelectionIntentTracker {
  private hasRange = false;
  private movedDuringTouch = false;

  /** A new touch started on the composer. */
  beginTouch(): void {
    this.movedDuringTouch = false;
  }

  /** The input reported a selection change (any time, touch down or not). */
  noteSelection(selection: TextSelection): void {
    this.hasRange = selection.end !== selection.start;
    this.movedDuringTouch = true;
  }

  /** The input lost focus: its selection is gone with the keyboard. */
  clear(): void {
    this.hasRange = false;
    this.movedDuringTouch = false;
  }

  isSelecting(): boolean {
    return this.hasRange || this.movedDuringTouch;
  }
}
