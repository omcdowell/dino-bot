import { describe, expect, it } from "vitest";
import {
  CHROME_SWIPE_MIN_VY,
  isComposerDismissSwipe,
  SelectionIntentTracker,
  SWIPE_MIN_DY,
  TEXT_FLICK_MIN_VY,
} from "./model";

const ON_TEXT = { startedOnText: true, selecting: false };
const ON_CHROME = { startedOnText: false, selecting: false };
const SELECTING_ON_TEXT = { startedOnText: true, selecting: true };

describe("isComposerDismissSwipe", () => {
  it("ignores taps, jitter, upward and sideways moves", () => {
    expect(isComposerDismissSwipe({ dx: 0, dy: 0, vy: 0 }, ON_CHROME)).toBe(false);
    expect(isComposerDismissSwipe({ dx: 2, dy: SWIPE_MIN_DY, vy: 3 }, ON_CHROME)).toBe(false);
    expect(isComposerDismissSwipe({ dx: 0, dy: -40, vy: -3 }, ON_CHROME)).toBe(false);
    expect(isComposerDismissSwipe({ dx: 30, dy: 40, vy: 3 }, ON_CHROME)).toBe(false);
  });

  it("a downward swipe on the box outside the text dismisses", () => {
    expect(isComposerDismissSwipe({ dx: 4, dy: 30, vy: CHROME_SWIPE_MIN_VY }, ON_CHROME)).toBe(
      true,
    );
  });

  it("a fast flick down that starts on the text dismisses", () => {
    expect(isComposerDismissSwipe({ dx: 4, dy: 40, vy: TEXT_FLICK_MIN_VY }, ON_TEXT)).toBe(true);
  });

  it("a slow drag on the text with no selection stays with the text (scroll, caret)", () => {
    expect(isComposerDismissSwipe({ dx: 0, dy: 80, vy: TEXT_FLICK_MIN_VY - 0.1 }, ON_TEXT)).toBe(
      false,
    );
    expect(isComposerDismissSwipe({ dx: 0, dy: 80, vy: CHROME_SWIPE_MIN_VY }, ON_TEXT)).toBe(false);
  });

  it("dragging a selection down never dismisses, however fast", () => {
    expect(isComposerDismissSwipe({ dx: 0, dy: 60, vy: 0.4 }, SELECTING_ON_TEXT)).toBe(false);
    expect(isComposerDismissSwipe({ dx: 0, dy: 120, vy: 5 }, SELECTING_ON_TEXT)).toBe(false);
    expect(
      isComposerDismissSwipe({ dx: 0, dy: 120, vy: 5 }, { ...ON_CHROME, selecting: true }),
    ).toBe(false);
  });
});

describe("SelectionIntentTracker", () => {
  it("is not selecting with a collapsed caret that does not move during the touch", () => {
    const tracker = new SelectionIntentTracker();
    tracker.noteSelection({ start: 5, end: 5 });
    tracker.beginTouch();
    expect(tracker.isSelecting()).toBe(false);
  });

  it("a range selection (handles showing) counts for every touch until it collapses", () => {
    const tracker = new SelectionIntentTracker();
    tracker.noteSelection({ start: 5, end: 12 });
    tracker.beginTouch();
    expect(tracker.isSelecting()).toBe(true);
    tracker.noteSelection({ start: 12, end: 12 });
    tracker.beginTouch();
    expect(tracker.isSelecting()).toBe(false);
  });

  it("a caret moved during the touch (long-press loupe drag) counts as selecting", () => {
    const tracker = new SelectionIntentTracker();
    tracker.beginTouch();
    tracker.noteSelection({ start: 9, end: 9 });
    expect(tracker.isSelecting()).toBe(true);
    tracker.beginTouch();
    expect(tracker.isSelecting()).toBe(false);
  });

  it("blur clears the selection", () => {
    const tracker = new SelectionIntentTracker();
    tracker.noteSelection({ start: 1, end: 4 });
    tracker.clear();
    tracker.beginTouch();
    expect(tracker.isSelecting()).toBe(false);
  });
});
