export interface BottomSheetController {
  present(): void;
  dismiss(): void;
}

export interface BottomSheetVisibilityInput {
  visible: boolean;
  isEnabled?: boolean;
}

/**
 * The system Back press, as the tracker needs it.
 *
 * A sheet is presented through `@gorhom/portal`, which renders it into the app's own view tree
 * rather than a native modal window, so Android delivers Back to the navigator underneath it
 * unless something on top claims the press first.
 *
 * `subscribe` registers a listener and returns its removal. The listener returns `true` when it
 * claims the press. Listeners are offered the press newest-first, so a tracker holds its
 * subscription only while its sheet is on screen, and a stacked sheet answers before the one
 * below it.
 */
export interface BackPressSource {
  subscribe(onBackPress: () => boolean): () => void;
}

export interface BottomSheetVisibilityTracker {
  attachController(controller: BottomSheetController | null): void;
  syncDesired(input: BottomSheetVisibilityInput): void;
  handleSheetIndexChange(index: number): void;
  handleSheetDismiss(): void;
}

/**
 * - `hidden`: the sheet went down without being asked to (a swipe); its dismissal follows. It can
 *   still be mounted, so an owner that lets go of it now asks for that dismissal as well.
 * - `closing`: the sheet was asked to close, by its owner or by Back. It stays closing until the
 *   dismissal is reported, whatever index the sheet still reports on its way.
 * - `dismissed`: the sheet is gone and its owner was told, but still says `visible`.
 */
type BottomSheetPhase = "closed" | "presenting" | "presented" | "hidden" | "closing" | "dismissed";

export function createBottomSheetVisibilityTracker(opts: {
  onClose: () => void;
  backPress?: BackPressSource;
}): BottomSheetVisibilityTracker {
  let controller: BottomSheetController | null = null;
  let visible = false;
  let isEnabled: boolean | undefined;
  let phase: BottomSheetPhase = "closed";
  /** The owner has let go of the sheet that is up, so a `visible` after that asks for a new one. */
  let isReleased = false;
  let releaseBackPress: (() => void) | null = null;

  function setPhase(next: BottomSheetPhase): void {
    phase = next;
    syncBackPress();
  }

  /** Holds the Back press for exactly the window the sheet is on screen, and no longer. */
  function syncBackPress(): void {
    const wantsBackPress = phase === "presented" && controller !== null;
    if (wantsBackPress === (releaseBackPress !== null)) return;
    if (!wantsBackPress) {
      releaseBackPress?.();
      releaseBackPress = null;
      return;
    }
    releaseBackPress =
      opts.backPress?.subscribe(() => {
        dismiss();
        return true;
      }) ?? null;
  }

  function present(): void {
    if (!controller || phase !== "closed" || !visible || isEnabled === false) return;
    isReleased = false;
    setPhase("presenting");
    controller.present();
  }

  function dismiss(): void {
    if (phase !== "presenting" && phase !== "presented" && phase !== "hidden") return;
    setPhase("closing");
    // Without a controller the sheet has left the tree, and closes by itself.
    controller?.dismiss();
  }

  return {
    attachController(next) {
      controller = next;
      // A sheet that left the tree cannot answer, so it lets go of the press without changing
      // phase: the parent has not acknowledged the dismissal yet.
      syncBackPress();
      present();
    },
    syncDesired(next) {
      visible = next.visible;
      isEnabled = next.isEnabled;
      if (visible) {
        // While the last one is still closing this waits for its dismissal.
        present();
        return;
      }
      isReleased = true;
      if (phase === "dismissed") {
        setPhase("closed");
        return;
      }
      dismiss();
    },
    handleSheetIndexChange(index) {
      if (index !== -1) {
        if (phase === "presenting" || phase === "hidden") setPhase("presented");
        return;
      }
      if (phase === "presenting" || phase === "presented") setPhase("hidden");
    },
    handleSheetDismiss() {
      if (phase === "closed" || phase === "dismissed") return;
      if (visible && !isReleased) {
        setPhase("dismissed");
        opts.onClose();
        return;
      }
      setPhase("closed");
      present();
    },
  };
}
