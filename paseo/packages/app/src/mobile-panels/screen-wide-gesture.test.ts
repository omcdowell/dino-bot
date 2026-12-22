import { describe, expect, it } from "vitest";
import { Gesture } from "react-native-gesture-handler";
import { screenWideGesture } from "./screen-wide-gesture";

const native = { isWeb: false };
const web = { isWeb: true };

describe("screenWideGesture", () => {
  it("keeps the same gesture on native when it is turned off, so the routes inside stay mounted", () => {
    const pan = Gesture.Pan().enabled(false);
    // Swapping in another gesture changes the detector's wrapper (AnimatedWrap -> Wrap) on native,
    // which remounts the router's host stack: the first link after pairing went back to the home.
    expect(screenWideGesture(pan, false, native)).toBe(pan);
    expect(screenWideGesture(pan, true, native)).toBe(pan);
  });

  it("attaches no handler on web when it is turned off", () => {
    const pan = Gesture.Pan();
    const off = screenWideGesture(pan, false, web);
    expect(off).not.toBe(pan);
    expect(off.toGestureArray()).toEqual([]);
    expect(screenWideGesture(pan, true, web)).toBe(pan);
  });
});
