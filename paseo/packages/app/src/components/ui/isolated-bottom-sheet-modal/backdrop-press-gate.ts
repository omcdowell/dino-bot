/**
 * What the backdrop dismisses: the top sheet of `@gorhom/bottom-sheet`'s modal stack.
 */
export interface BackdropDismissTarget {
  dismiss(): void;
}

/**
 * When a backdrop press may close the sheet.
 *
 * Gorhom's `BottomSheetModal.dismiss` takes the modal out of the stack and then calls
 * `forceClose`, which returns without doing anything while the sheet has no closed position yet
 * (before its first layout). A press in that window left the sheet mounted off screen with its
 * owner still open, and no dismissal ever reported. So a press that lands before the sheet starts
 * to present is held, and dismisses once it does; later presses dismiss at once.
 */
export interface BackdropPressGate {
  /** The backdrop was pressed. */
  press(): void;
  /** Whether the sheet has started to present (its animated index is above -1). */
  handlePresentingChange(presenting: boolean): void;
}

export function createBackdropPressGate(target: BackdropDismissTarget): BackdropPressGate {
  let hasStarted = false;
  let pendingPress = false;
  return {
    press() {
      if (!hasStarted) {
        pendingPress = true;
        return;
      }
      target.dismiss();
    },
    handlePresentingChange(presenting) {
      if (!presenting || hasStarted) return;
      hasStarted = true;
      if (!pendingPress) return;
      pendingPress = false;
      target.dismiss();
    },
  };
}
