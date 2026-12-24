// The real sheet is a native presentation with a deep native module graph; tests that reach a menu do
// so through the popover, so rendering nothing is enough to keep the module graph importable.
// Its constants are plain values, so they come from the package itself.
import { ANIMATION_STATUS, KEYBOARD_STATUS } from "@gorhom/bottom-sheet/src/constants";

export * from "@gorhom/bottom-sheet/src/constants";

const Stub = () => null;
const PassThrough = ({ children }: { children?: unknown }) => children;
const unused = (name: string) => (): never => {
  throw new Error(`${name} needs the real @gorhom/bottom-sheet: cover it in browser E2E tests`);
};

export default Stub;
export const BottomSheetModal = Stub;
export const BottomSheetModalProvider = PassThrough;
export const BottomSheetBackdrop = Stub;
export const BottomSheetDraggableView = PassThrough;
export const BottomSheetFlashList = Stub;
export const BottomSheetFlatList = Stub;
export const BottomSheetFooter = PassThrough;
export const BottomSheetFooterContainer = Stub;
export const BottomSheetHandle = Stub;
export const BottomSheetScrollView = PassThrough;
export const BottomSheetSectionList = Stub;
export const BottomSheetTextInput = Stub;
export const BottomSheetView = PassThrough;
export const BottomSheetVirtualizedList = Stub;
export const TouchableHighlight = PassThrough;
export const TouchableOpacity = PassThrough;
export const TouchableWithoutFeedback = PassThrough;

export const createBottomSheetScrollableComponent = unused("createBottomSheetScrollableComponent");
export const enableLogging = unused("enableLogging");
export const useBottomSheet = unused("useBottomSheet");
export const useBottomSheetGestureHandlers = unused("useBottomSheetGestureHandlers");
export const useBottomSheetModal = unused("useBottomSheetModal");
export const useBottomSheetScrollableCreator = unused("useBottomSheetScrollableCreator");
export const useBottomSheetSpringConfigs = unused("useBottomSheetSpringConfigs");
export const useBottomSheetTimingConfigs = unused("useBottomSheetTimingConfigs");
export const useGestureEventsHandlersDefault = unused("useGestureEventsHandlersDefault");
export const useScrollEventsHandlersDefault = unused("useScrollEventsHandlersDefault");
export const useScrollHandler = unused("useScrollHandler");
export const useScrollableSetter = unused("useScrollableSetter");

// Outside a sheet the real hook answers null when asked not to throw, and no test is inside one.
export const useBottomSheetModalInternal = () => null;

// The app imports the internal layout values to compute the visible sheet body.
const sharedValue = (value: unknown) => ({ get: () => value });

export function useBottomSheetInternal() {
  return {
    animatedAnimationState: sharedValue({ status: ANIMATION_STATUS.UNDETERMINED }),
    animatedContentGestureState: sharedValue(0),
    animatedDetentsState: sharedValue({ detents: [] as number[] }),
    animatedHandleGestureState: sharedValue(0),
    animatedKeyboardState: sharedValue({
      heightWithinContainer: 0,
      status: KEYBOARD_STATUS.HIDDEN,
    }),
    animatedLayoutState: sharedValue({ containerHeight: 0, handleHeight: 0 }),
    animatedPosition: sharedValue(0),
  };
}
