import { describe, expect, it, vi } from "vitest";
import { ComposerSwipeController } from "./controller";

/**
 * Regression (3 Dec): dragging a selection handle down across lines of a long draft closed the
 * keyboard and swiped the composer away. The October rule dismissed any quick downward move that
 * started anywhere on the composer, text and selection drags included.
 *
 * Each test replays the responder system's call order for one touch: container start capture,
 * the text wrapper's start capture when the touch lands on the text, then move captures.
 */
function setup() {
  const dismiss = vi.fn();
  const controller = new ComposerSwipeController({ hasOnScreenKeyboard: () => true, dismiss });
  return { controller, dismiss };
}

function touchOnText(controller: ComposerSwipeController) {
  expect(controller.onContainerStart()).toBe(false);
  expect(controller.onTextStart()).toBe(false);
}

function touchOnChrome(controller: ComposerSwipeController) {
  expect(controller.onContainerStart()).toBe(false);
}

/** A drag down in 10-point steps at speed vy (points/ms). */
function dragDown(controller: ComposerSwipeController, toDy: number, vy: number) {
  for (let dy = 10; dy <= toDy; dy += 10) {
    expect(controller.onContainerMove({ dx: 1, dy, vy })).toBe(false);
  }
}

describe("ComposerSwipeController", () => {
  it("dragging a selection handle down quickly does not dismiss", () => {
    const { controller, dismiss } = setup();
    controller.onSelectionChange({ start: 40, end: 49 });
    touchOnText(controller);
    dragDown(controller, 30, 0.8);
    controller.onSelectionChange({ start: 40, end: 80 });
    dragDown(controller, 200, 2);
    expect(dismiss).not.toHaveBeenCalled();
  });

  it("a long-press drag that moves the caret does not dismiss", () => {
    const { controller, dismiss } = setup();
    controller.onSelectionChange({ start: 3, end: 3 });
    touchOnText(controller);
    controller.onSelectionChange({ start: 7, end: 7 });
    dragDown(controller, 120, 0.6);
    controller.onSelectionChange({ start: 70, end: 70 });
    dragDown(controller, 200, 2);
    expect(dismiss).not.toHaveBeenCalled();
  });

  it("a slow drag on the text with no selection stays with the text", () => {
    const { controller, dismiss } = setup();
    controller.onSelectionChange({ start: 3, end: 3 });
    touchOnText(controller);
    dragDown(controller, 200, 0.5);
    expect(dismiss).not.toHaveBeenCalled();
  });

  it("a fast flick down on the text with no selection dismisses once", () => {
    const { controller, dismiss } = setup();
    controller.onSelectionChange({ start: 3, end: 3 });
    touchOnText(controller);
    dragDown(controller, 200, 2);
    expect(dismiss).toHaveBeenCalledTimes(1);
  });

  it("a fast flick while a selection is showing does not dismiss", () => {
    const { controller, dismiss } = setup();
    controller.onSelectionChange({ start: 10, end: 20 });
    touchOnText(controller);
    dragDown(controller, 200, 3);
    touchOnChrome(controller);
    dragDown(controller, 200, 3);
    expect(dismiss).not.toHaveBeenCalled();
  });

  it("a downward swipe on the box outside the text dismisses", () => {
    const { controller, dismiss } = setup();
    touchOnChrome(controller);
    dragDown(controller, 60, 0.4);
    expect(dismiss).toHaveBeenCalledTimes(1);
  });

  it("once the selection collapses (tap elsewhere) the flick works again", () => {
    const { controller, dismiss } = setup();
    controller.onSelectionChange({ start: 10, end: 20 });
    controller.onSelectionChange({ start: 20, end: 20 });
    touchOnText(controller);
    dragDown(controller, 60, 2);
    expect(dismiss).toHaveBeenCalledTimes(1);
  });

  it("the text flag does not leak into the next touch", () => {
    const { controller, dismiss } = setup();
    touchOnText(controller);
    dragDown(controller, 60, 0.4);
    expect(dismiss).not.toHaveBeenCalled();
    touchOnChrome(controller);
    dragDown(controller, 60, 0.4);
    expect(dismiss).toHaveBeenCalledTimes(1);
  });

  it("with a hardware keyboard (no on-screen keyboard) nothing is blurred", () => {
    const dismiss = vi.fn();
    const controller = new ComposerSwipeController({ hasOnScreenKeyboard: () => false, dismiss });
    touchOnChrome(controller);
    dragDown(controller, 60, 2);
    expect(dismiss).not.toHaveBeenCalled();
  });
});
