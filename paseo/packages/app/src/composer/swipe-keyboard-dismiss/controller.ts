import {
  isComposerDismissSwipe,
  SelectionIntentTracker,
  type SwipeGesture,
  type TextSelection,
} from "./model";

export interface ComposerSwipeControllerDeps {
  /** True when an on-screen keyboard is up (a hardware keyboard leaves no inset). */
  hasOnScreenKeyboard: () => boolean;
  /** Blur the focused input and close the keyboard. */
  dismiss: () => void;
}

/**
 * The composer's swipe-to-dismiss responder logic, free of React Native so it can be tested with
 * the exact call order the responder system uses: container start capture, then (when the touch
 * landed on the text) the text wrapper's start capture, then move captures; selection-change and
 * blur events arrive from the input at any time. Every handler answers false: the composer only
 * watches and never takes the touch.
 */
export class ComposerSwipeController {
  private startedOnText = false;
  private done = false;
  private readonly selection = new SelectionIntentTracker();

  constructor(private readonly deps: ComposerSwipeControllerDeps) {}

  /** Container View, onStartShouldSetResponderCapture. */
  onContainerStart = (): boolean => {
    this.startedOnText = false;
    this.done = false;
    this.selection.beginTouch();
    return false;
  };

  /** Text input wrapper View, onStartShouldSetResponderCapture (runs after the container's). */
  onTextStart = (): boolean => {
    this.startedOnText = true;
    return false;
  };

  /** Container View, onMoveShouldSetResponderCapture. */
  onContainerMove = (gesture: SwipeGesture): boolean => {
    if (this.done) {
      return false;
    }
    const intent = { startedOnText: this.startedOnText, selecting: this.selection.isSelecting() };
    if (!isComposerDismissSwipe(gesture, intent)) {
      return false;
    }
    this.done = true;
    if (this.deps.hasOnScreenKeyboard()) {
      this.deps.dismiss();
    }
    return false;
  };

  onSelectionChange = (selection: TextSelection): void => {
    this.selection.noteSelection(selection);
  };

  onBlur = (): void => {
    this.selection.clear();
  };
}
