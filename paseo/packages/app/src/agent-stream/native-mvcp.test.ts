import { describe, expect, it } from "vitest";
import { nativeMaintainVisibleContentPosition } from "./native-mvcp";

describe("nativeMaintainVisibleContentPosition", () => {
  const config = { minIndexForVisible: 0, autoscrollToTopThreshold: 0 };

  it("is off while the list is pinned to the bottom, on every platform", () => {
    expect(nativeMaintainVisibleContentPosition("sticky-bottom", config)).toBeUndefined();
  });

  it("keeps the reading position once the user has scrolled up into history", () => {
    expect(nativeMaintainVisibleContentPosition("detached", config)).toBe(config);
  });
});
