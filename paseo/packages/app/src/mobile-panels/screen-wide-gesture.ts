import { Gesture } from "react-native-gesture-handler";

type PanGesture = ReturnType<typeof Gesture.Pan>;

/** A detector given this attaches no gesture handler. */
const NO_HANDLER = Gesture.Race();

/**
 * The gesture for a detector that wraps the routes (ROUTES_KEEP_THEIR_PARENTS in app/_layout.tsx),
 * off or on. Each platform has its own constraint:
 *
 * - Web: off, the detector holds no handler at all. react-native-gesture-handler 2.28 registers a
 *   handler's pointer listeners whatever `enabled` says and captures each pointer pressed under
 *   it, which breaks text selection drags across the app. On web the detector draws the same
 *   wrapper either way, so the swap remounts nothing.
 * - Native: off, the detector keeps the same gesture, disabled by its own `.enabled(false)`. The
 *   detector draws `AnimatedWrap` for a Reanimated (worklet) gesture and `Wrap` for the empty
 *   one, so swapping them remounts every route inside: the host stack starts again at its index,
 *   and the first link opened after pairing lands back on the home.
 */
export function screenWideGesture<T extends PanGesture>(
  gesture: T,
  enabled: boolean,
  platform: { isWeb: boolean },
): T | typeof NO_HANDLER {
  if (enabled || !platform.isWeb) return gesture;
  return NO_HANDLER;
}
