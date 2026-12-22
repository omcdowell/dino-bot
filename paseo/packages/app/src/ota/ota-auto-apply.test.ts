import { describe, expect, it } from "vitest";
import {
  BackgroundTimer,
  OTA_AUTO_APPLY_AFTER_BACKGROUND_MS,
  decideOtaAutoApply,
  otaAutoApplyLogLine,
} from "./ota-auto-apply";
import { heldOtaReloadGuards, holdOtaReload, withOtaReloadHold } from "./reload-guards";

const MIN = 60_000;
const READY = "ca3ddcdc-0000-4000-8000-000000000000";

describe("decideOtaAutoApply", () => {
  it("is 15 minutes", () => {
    expect(OTA_AUTO_APPLY_AFTER_BACKGROUND_MS).toBe(15 * MIN);
  });

  it("applies a ready update after 15 minutes or more in the background", () => {
    for (const backgroundMs of [15 * MIN, 37 * 60 * MIN]) {
      expect(
        decideOtaAutoApply({ platform: "ios", backgroundMs, readyUpdateId: READY, guards: [] }),
      ).toEqual({ apply: true, updateId: READY, backgroundMs });
    }
    expect(
      decideOtaAutoApply({
        platform: "android",
        backgroundMs: 15 * MIN,
        readyUpdateId: READY,
        guards: [],
      }).apply,
    ).toBe(true);
  });

  it("does not apply at 14 minutes", () => {
    expect(
      decideOtaAutoApply({
        platform: "ios",
        backgroundMs: 14 * MIN,
        readyUpdateId: READY,
        guards: [],
      }),
    ).toMatchObject({ apply: false, reason: "short-background" });
    expect(
      decideOtaAutoApply({
        platform: "ios",
        backgroundMs: 15 * MIN - 1,
        readyUpdateId: READY,
        guards: [],
      }).apply,
    ).toBe(false);
  });

  it("does not apply with no ready update", () => {
    expect(
      decideOtaAutoApply({
        platform: "ios",
        backgroundMs: 60 * MIN,
        readyUpdateId: null,
        guards: [],
      }),
    ).toMatchObject({ apply: false, reason: "no-ready-update" });
  });

  it("does not apply while a guard is active, and names it", () => {
    expect(
      decideOtaAutoApply({
        platform: "ios",
        backgroundMs: 60 * MIN,
        readyUpdateId: READY,
        guards: ["dictation", "pairing"],
      }),
    ).toMatchObject({ apply: false, reason: "guarded", guards: ["dictation", "pairing"] });
  });

  it("never applies on web or desktop", () => {
    for (const platform of ["web", "macos", "windows"]) {
      expect(
        decideOtaAutoApply({ platform, backgroundMs: 60 * MIN, readyUpdateId: READY, guards: [] }),
      ).toMatchObject({ apply: false, reason: "not-native" });
    }
  });
});

describe("BackgroundTimer", () => {
  function timer() {
    let clock = 0;
    const t = new BackgroundTimer(() => clock);
    return {
      t,
      advance: (ms: number) => {
        clock += ms;
      },
    };
  }

  it("counts the time in background up to active", () => {
    const { t, advance } = timer();
    expect(t.change("background")).toBeNull();
    advance(20 * MIN);
    expect(t.change("active")).toBe(20 * MIN);
  });

  it("does not count inactive time", () => {
    const { t, advance } = timer();
    t.change("inactive");
    advance(10 * MIN);
    t.change("background");
    advance(10 * MIN);
    t.change("inactive");
    advance(10 * MIN);
    expect(t.change("active")).toBe(10 * MIN);

    t.change("inactive");
    advance(30 * MIN);
    expect(t.change("active")).toBe(0);
  });

  it("adds up separate background spells before one return, and starts again after it", () => {
    const { t, advance } = timer();
    t.change("background");
    advance(8 * MIN);
    t.change("inactive");
    advance(1 * MIN);
    t.change("background");
    advance(8 * MIN);
    expect(t.change("active")).toBe(16 * MIN);
    t.change("background");
    advance(1 * MIN);
    expect(t.change("active")).toBe(1 * MIN);
  });
});

describe("otaAutoApplyLogLine", () => {
  it("logs an apply and every skip after a long time away, with the reason", () => {
    expect(otaAutoApplyLogLine({ apply: true, updateId: READY, backgroundMs: 20 * MIN })).toBe(
      "auto-apply ca3ddcdc after 20 min in background",
    );
    expect(
      otaAutoApplyLogLine({
        apply: false,
        reason: "guarded",
        backgroundMs: 20 * MIN,
        guards: ["voice", "attachment"],
      }),
    ).toBe("auto-apply skipped after 20 min in background: voice,attachment");
    expect(
      otaAutoApplyLogLine({ apply: false, reason: "no-ready-update", backgroundMs: 20 * MIN }),
    ).toBe("auto-apply skipped after 20 min in background: no-ready-update");
  });

  it("stays quiet for a short trip away and on web", () => {
    expect(
      otaAutoApplyLogLine({ apply: false, reason: "short-background", backgroundMs: MIN }),
    ).toBeNull();
    expect(
      otaAutoApplyLogLine({ apply: false, reason: "not-native", backgroundMs: 60 * MIN }),
    ).toBeNull();
  });
});

describe("reload holds", () => {
  it("holds until released, however the work ends", async () => {
    const releaseA = holdOtaReload("pairing");
    const releaseB = holdOtaReload("pairing");
    expect(heldOtaReloadGuards()).toEqual(["pairing"]);
    releaseA();
    expect(heldOtaReloadGuards()).toEqual(["pairing"]);
    releaseB();
    releaseB();
    expect(heldOtaReloadGuards()).toEqual([]);

    let seen: string[] = [];
    await expect(
      withOtaReloadHold("attachment", async () => {
        seen = heldOtaReloadGuards();
        throw new Error("upload failed");
      }),
    ).rejects.toThrow("upload failed");
    expect(seen).toEqual(["attachment"]);
    expect(heldOtaReloadGuards()).toEqual([]);
  });
});
