import { createContext, useContext, useMemo, useRef } from "react";
// Only the static TextInput.State API (blur the focused input); no raw TextInput is rendered here.
// oxlint-disable-next-line no-restricted-imports
import { Keyboard, PanResponder, TextInput, type GestureResponderHandlers } from "react-native";
import { useKeyboardShift } from "@/keyboard/shift";
import { isWeb } from "@/constants/platform";
import { ComposerSwipeController } from "./controller";
import type { TextSelection } from "./model";

/** Spread onto the View that wraps the composer's text input. */
export interface ComposerSwipeTextHandlers {
  onStartShouldSetResponderCapture?: () => boolean;
}

export interface ComposerSwipeDismiss {
  /** Spread onto the composer's container View. */
  containerHandlers: GestureResponderHandlers | undefined;
  /** Handed to the text input's wrapper through ComposerSwipeTextContext. */
  textHandlers: ComposerSwipeTextHandlers;
  /** Call from the input's onSelectionChange. */
  onSelectionChange: (selection: TextSelection) => void;
  /** Call when the input loses focus. */
  onBlur: () => void;
}

const NO_TEXT_HANDLERS: ComposerSwipeTextHandlers = {};

/** Carries the text-wrapper handlers from the composer down to MessageInput's text surface. */
export const ComposerSwipeTextContext = createContext<ComposerSwipeTextHandlers>(NO_TEXT_HANDLERS);

export function useComposerSwipeTextHandlers(): ComposerSwipeTextHandlers {
  return useContext(ComposerSwipeTextContext);
}

function blurAndDismiss(): void {
  const focusedInput = TextInput.State.currentlyFocusedInput();
  if (focusedInput) {
    TextInput.State.blurTextInput(focusedInput);
  }
  Keyboard.dismiss();
}

/**
 * Swipe down on the composer to close the keyboard, decided by intent (rules in ./model, responder
 * logic in ./controller): a text selection never dismisses, a touch on the text needs a fast
 * flick, the rest of the box a swipe.
 *
 * The composer never takes the touch: the PanResponder only watches in the capture phase and
 * always answers "not mine", so taps, native text selection and the input's own scrolling keep
 * the touch. "Started on the text" comes from the responder system's capture pass, which runs root
 * to target: the container resets the flag, then the text wrapper (an ancestor of the input only)
 * sets it. Web is left out: there a mouse drag down is text selection.
 */
export function useComposerSwipeDismiss(): ComposerSwipeDismiss {
  const { shift } = useKeyboardShift();
  const shiftRef = useRef(shift);
  shiftRef.current = shift;
  const controllerRef = useRef<ComposerSwipeController | null>(null);
  if (!controllerRef.current) {
    // Same gate and blur+dismiss pair as the history's flick-to-dismiss
    // (agent-stream/scroll-keyboard-dismiss).
    controllerRef.current = new ComposerSwipeController({
      hasOnScreenKeyboard: () => shiftRef.current.value > 0,
      dismiss: blurAndDismiss,
    });
  }
  const controller = controllerRef.current;

  return useMemo<ComposerSwipeDismiss>(() => {
    if (isWeb) {
      return {
        containerHandlers: undefined,
        textHandlers: NO_TEXT_HANDLERS,
        onSelectionChange: controller.onSelectionChange,
        onBlur: controller.onBlur,
      };
    }
    const containerHandlers = PanResponder.create({
      onStartShouldSetPanResponderCapture: controller.onContainerStart,
      onMoveShouldSetPanResponderCapture: (_event, gesture) => controller.onContainerMove(gesture),
    }).panHandlers;
    return {
      containerHandlers,
      textHandlers: { onStartShouldSetResponderCapture: controller.onTextStart },
      onSelectionChange: controller.onSelectionChange,
      onBlur: controller.onBlur,
    };
  }, [controller]);
}
