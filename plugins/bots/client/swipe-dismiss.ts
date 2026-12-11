/**
 * Swipe down on the group composer to close the keyboard. Rules and responder logic:
 * swipe-dismiss-model.ts (by intent: a text selection never dismisses, a touch on the text needs a
 * fast flick, the rest of the box a swipe).
 *
 * The composer never takes the touch: the PanResponder only watches in the capture phase, calls
 * Keyboard.dismiss() once when the rule says so, and always answers "not mine". So taps into the
 * box, the send/@/mic buttons, native text selection and the input's own scrolling keep working.
 * "Started on the text" comes from the capture pass (root to target): the box resets it, then the
 * View around the TextInput sets it. Web is left out: there a mouse drag down is text selection and
 * the keyboard is the hardware one.
 */
import { useMemo, useRef } from "react";
import { Keyboard, PanResponder, Platform, type GestureResponderHandlers } from "react-native";
import { createSwipeDismissController, type SwipeDismissController } from "./swipe-dismiss-model";

export interface SwipeDownDismiss {
  /** Spread onto the composer's outer View. */
  boxHandlers: GestureResponderHandlers | undefined;
  /** Spread onto a View that wraps only the TextInput. */
  textHandlers: { onStartShouldSetResponderCapture?: () => boolean };
  /** Call from the TextInput's onSelectionChange. */
  onSelectionChange: (sel: { start: number; end: number }) => void;
  /** Call from the TextInput's onBlur. */
  onBlur: () => void;
}

export function useSwipeDownDismiss(): SwipeDownDismiss {
  const controller = useRef<SwipeDismissController | null>(null);
  if (!controller.current) controller.current = createSwipeDismissController(() => Keyboard.dismiss());
  const ctl = controller.current;
  return useMemo(() => {
    if (Platform.OS === "web") {
      return { boxHandlers: undefined, textHandlers: {}, onSelectionChange: ctl.onSelectionChange, onBlur: ctl.onBlur };
    }
    const boxHandlers = PanResponder.create({
      onStartShouldSetPanResponderCapture: ctl.onBoxStart,
      onMoveShouldSetPanResponderCapture: (_e, g) => ctl.onBoxMove(g),
    }).panHandlers;
    return {
      boxHandlers,
      textHandlers: { onStartShouldSetResponderCapture: ctl.onTextStart },
      onSelectionChange: ctl.onSelectionChange,
      onBlur: ctl.onBlur,
    };
  }, [ctl]);
}
