import { ANIMATION_STATUS, useBottomSheetInternal } from "@gorhom/bottom-sheet";
import type { ReactNode } from "react";
import { State } from "react-native-gesture-handler";
import Animated, {
  useAnimatedReaction,
  useAnimatedStyle,
  useSharedValue,
} from "react-native-reanimated";
import { hiddenContentHeight, nextRestingPosition } from "./resting-position";

const BODY_STYLE = { flex: 1, minHeight: 0 } as const;

/**
 * Ends the content at the screen's edge at every size of the sheet. A mouse wheel, `scrollToEnd`
 * and keyboard focus all scroll a list at the smaller sizes too, and its last rows would come to
 * rest below the screen.
 */
export function SheetBody({ children }: { children?: ReactNode }) {
  const {
    animatedAnimationState,
    animatedContentGestureState,
    animatedDetentsState,
    animatedHandleGestureState,
    animatedPosition,
  } = useBottomSheetInternal();
  const restingPosition = useSharedValue<number | null>(null);

  useAnimatedReaction(
    () => {
      const { highestDetentPosition, closedDetentPosition } = animatedDetentsState.get();
      const { status, nextPosition } = animatedAnimationState.get();
      return nextRestingPosition(restingPosition.get(), {
        position: animatedPosition.get(),
        highestPosition: highestDetentPosition,
        closedPosition: closedDetentPosition,
        targetPosition: status === ANIMATION_STATUS.RUNNING ? nextPosition : undefined,
        isDragging:
          animatedContentGestureState.get() === State.ACTIVE ||
          animatedHandleGestureState.get() === State.ACTIVE,
      });
    },
    (next) => {
      if (next !== restingPosition.get()) restingPosition.set(next);
    },
  );

  const bodyStyle = useAnimatedStyle(() => ({
    marginBottom: hiddenContentHeight(
      restingPosition.get(),
      animatedDetentsState.get().highestDetentPosition,
    ),
  }));

  return <Animated.View style={[BODY_STYLE, bodyStyle]}>{children}</Animated.View>;
}
