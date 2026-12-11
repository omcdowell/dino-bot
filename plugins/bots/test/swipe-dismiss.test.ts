import { test } from "node:test";
import assert from "node:assert/strict";
import {
  CHROME_SWIPE_MIN_VY,
  isDismissSwipe,
  SWIPE_MIN_DY,
  createSwipeDismissController,
  type SwipeDismissController,
  TEXT_FLICK_MIN_VY,
} from "../client/swipe-dismiss-model";

// Regression (3 Dec): dragging a selection down across lines of a long draft swiped the group
// composer's keyboard away; the October rule dismissed any quick downward move on the box.

const ON_TEXT = { startedOnText: true, selecting: false };
const ON_BOX = { startedOnText: false, selecting: false };

test("taps, jitter, upward and sideways moves never dismiss", () => {
  assert.equal(isDismissSwipe({ dx: 0, dy: 0, vy: 0 }, ON_BOX), false);
  assert.equal(isDismissSwipe({ dx: 2, dy: SWIPE_MIN_DY, vy: 3 }, ON_BOX), false);
  assert.equal(isDismissSwipe({ dx: 0, dy: -40, vy: -3 }, ON_BOX), false);
  assert.equal(isDismissSwipe({ dx: 30, dy: 40, vy: 3 }, ON_BOX), false);
});

test("a swipe down on the box outside the text dismisses; on the text it needs a flick", () => {
  assert.equal(isDismissSwipe({ dx: 4, dy: 30, vy: CHROME_SWIPE_MIN_VY }, ON_BOX), true);
  assert.equal(isDismissSwipe({ dx: 4, dy: 30, vy: CHROME_SWIPE_MIN_VY }, ON_TEXT), false);
  assert.equal(isDismissSwipe({ dx: 4, dy: 30, vy: TEXT_FLICK_MIN_VY }, ON_TEXT), true);
});

function run(steps: (ctl: SwipeDismissController) => void): number {
  let dismissed = 0;
  const ctl = createSwipeDismissController(() => dismissed++);
  steps(ctl);
  return dismissed;
}
function drag(ctl: SwipeDismissController, toDy: number, vy: number) {
  for (let dy = 10; dy <= toDy; dy += 10) assert.equal(ctl.onBoxMove({ dx: 1, dy, vy }), false);
}
function onText(ctl: SwipeDismissController) {
  assert.equal(ctl.onBoxStart(), false);
  assert.equal(ctl.onTextStart(), false);
}

test("dragging a selection handle down does not dismiss, however fast", () => {
  const n = run((ctl) => {
    ctl.onSelectionChange({ start: 40, end: 49 });
    onText(ctl);
    drag(ctl, 200, 3);
  });
  assert.equal(n, 0);
});

test("a long-press caret drag (selection moving during the touch) does not dismiss", () => {
  const n = run((ctl) => {
    ctl.onSelectionChange({ start: 3, end: 3 });
    onText(ctl);
    ctl.onSelectionChange({ start: 9, end: 9 });
    drag(ctl, 200, 2);
  });
  assert.equal(n, 0);
});

test("a slow drag on the text with no selection does not dismiss", () => {
  const n = run((ctl) => {
    onText(ctl);
    drag(ctl, 200, 0.5);
  });
  assert.equal(n, 0);
});

test("a fast flick on the text with no selection dismisses once", () => {
  const n = run((ctl) => {
    ctl.onSelectionChange({ start: 3, end: 3 });
    onText(ctl);
    drag(ctl, 200, 2);
  });
  assert.equal(n, 1);
});

test("after blur the old selection no longer blocks the swipe", () => {
  const n = run((ctl) => {
    ctl.onSelectionChange({ start: 1, end: 5 });
    ctl.onBlur();
    ctl.onBoxStart();
    drag(ctl, 60, 0.4);
  });
  assert.equal(n, 1);
});
