/**
 * Swipe down on the group composer to close the keyboard, decided by intent (13 Oct: "swiping down
 * on the text input box doesnt close the keyboard"; 3 Dec: dragging a selection down across lines
 * swiped the box away instead). Same rules as the app composer
 * (paseo packages/app/src/composer/swipe-keyboard-dismiss), kept apart because the plugin cannot
 * import app code:
 * - Selecting text (a range is selected, or the selection moved during this touch: long-press
 *   caret loupe, handle drag) never dismisses, however fast.
 * - A touch that starts on the text needs a fast flick down; a slow drag stays with the text
 *   (caret, native scrolling of a long draft).
 * - A touch on the rest of the box (hint line, buttons, padding) dismisses on a downward swipe.
 */

/** Minimum downward travel (points) before any swipe counts; ignores taps and jitter. */
export const SWIPE_MIN_DY = 20;
/** Downward speed (points/ms) a swipe on the box outside the text needs. */
export const CHROME_SWIPE_MIN_VY = 0.3;
/** Downward speed (points/ms) a swipe that starts on the text needs: a flick. */
export const TEXT_FLICK_MIN_VY = 1.5;

export interface SwipeGesture {
  dx: number;
  dy: number;
  vy: number;
}

export interface SwipeIntent {
  startedOnText: boolean;
  selecting: boolean;
}

export function isDismissSwipe(g: SwipeGesture, intent: SwipeIntent): boolean {
  if (intent.selecting) return false;
  if (!(g.dy > SWIPE_MIN_DY && g.dy > 2 * Math.abs(g.dx))) return false;
  return g.vy >= (intent.startedOnText ? TEXT_FLICK_MIN_VY : CHROME_SWIPE_MIN_VY);
}

/**
 * Responder logic, in the order the responder system calls it for one touch: box start capture,
 * then the text wrapper's start capture when the touch lands on the text, then move captures.
 * Selection changes and blur come from the input at any time. Every handler answers false.
 */
export interface SwipeDismissController {
  onBoxStart(): boolean;
  onTextStart(): boolean;
  onBoxMove(g: SwipeGesture): boolean;
  onSelectionChange(sel: { start: number; end: number }): void;
  onBlur(): void;
}

// A closure, not a class: the phone's Hermes evaluates plugin bundles from source and has no ES
// classes (Metro lowers them for app code; plugin bundles skip Metro). A class here made the group
// composer throw on its first render. test/plugin-compile.test.ts runs the bundle through hermesc.
export function createSwipeDismissController(dismiss: () => void): SwipeDismissController {
  let startedOnText = false;
  let done = false;
  let hasRange = false;
  let selectionMoved = false;
  return {
    onBoxStart: () => {
      startedOnText = false;
      done = false;
      selectionMoved = false;
      return false;
    },
    onTextStart: () => {
      startedOnText = true;
      return false;
    },
    onBoxMove: (g) => {
      if (done) return false;
      if (isDismissSwipe(g, { startedOnText, selecting: hasRange || selectionMoved })) {
        done = true;
        dismiss();
      }
      return false;
    },
    onSelectionChange: (sel) => {
      hasRange = sel.end !== sel.start;
      selectionMoved = true;
    },
    onBlur: () => {
      hasRange = false;
      selectionMoved = false;
    },
  };
}
