import { describe, expect, it } from "vitest";
import { type BackdropDismissTarget, createBackdropPressGate } from "./backdrop-press-gate";

/** Stands in for gorhom's modal stack: counts the dismissals it is asked for. */
class FakeModalStack implements BackdropDismissTarget {
  dismissals = 0;

  dismiss(): void {
    this.dismissals++;
  }
}

/**
 * The sheet's animated index as the web backdrop watches it (sheet-backdrop.web.tsx): -1 until
 * the sheet starts to present, and the gate hears each change of "above -1".
 */
function sheetIndex(gate: ReturnType<typeof createBackdropPressGate>, initial: number) {
  let presenting = initial > -1;
  gate.handlePresentingChange(presenting);
  return {
    set(next: number) {
      const now = next > -1;
      if (now !== presenting) gate.handlePresentingChange(now);
      presenting = now;
    },
  };
}

describe("backdrop press gate (SheetBackdrop, web)", () => {
  it("holds a press that lands before the sheet starts to present, then dismisses once", () => {
    // Gorhom drops a close before the sheet's first layout, and the sheet then stays open.
    const stack = new FakeModalStack();
    const gate = createBackdropPressGate(stack);
    const index = sheetIndex(gate, -1);

    gate.press();
    expect(stack.dismissals).toBe(0);

    index.set(-0.6);
    expect(stack.dismissals).toBe(1);

    index.set(0);
    expect(stack.dismissals).toBe(1);
  });

  it("dismisses at once when the sheet has already presented", () => {
    const stack = new FakeModalStack();
    const gate = createBackdropPressGate(stack);
    sheetIndex(gate, 0);

    gate.press();
    expect(stack.dismissals).toBe(1);
  });

  it("does not dismiss when the sheet starts to present without a press", () => {
    const stack = new FakeModalStack();
    const gate = createBackdropPressGate(stack);
    const index = sheetIndex(gate, -1);

    index.set(0);
    expect(stack.dismissals).toBe(0);
  });

  it("dismisses at once once the sheet has presented, even while it closes", () => {
    // The gate only waits for the first presentation; a closing sheet is gorhom's to handle.
    const stack = new FakeModalStack();
    const gate = createBackdropPressGate(stack);
    const index = sheetIndex(gate, 0);

    index.set(-1);
    gate.press();
    expect(stack.dismissals).toBe(1);
  });
});
