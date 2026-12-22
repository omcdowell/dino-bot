import { describe, expect, it } from "vitest";
import { OTA_CHECK_INTERVAL_MS, startOtaScheduler } from "./ota-runtime";
import type { OtaSyncResult } from "./ota-sync";

function harness(onForeground?: (backgroundMs: number) => Promise<"reloading" | "continue">) {
  let online = false;
  let storeListener: (() => void) | null = null;
  let appListener: ((state: string) => void) | null = null;
  let clock = 1_000;
  const pending: Array<(r: OtaSyncResult) => void> = [];
  const store = {
    listServerIds: () => ["srv"],
    getSnapshot: () => ({ connectionStatus: online ? "online" : "offline" }),
    subscribeAll: (listener: () => void) => {
      storeListener = listener;
      return () => {
        storeListener = null;
      };
    },
  };
  const appState = {
    addEventListener: (_: string, listener: (state: string) => void) => {
      appListener = listener;
      return { remove: () => (appListener = null) };
    },
  };
  const stop = startOtaScheduler({
    store: store as never,
    appState: appState as never,
    now: () => clock,
    sync: () => new Promise<OtaSyncResult>((resolve) => pending.push(resolve)),
    ...(onForeground ? { onForeground } : {}),
  });
  return {
    pending,
    stop,
    goOnline() {
      online = true;
      storeListener?.();
    },
    foreground() {
      appListener?.("active");
    },
    change(state: string) {
      appListener?.(state);
    },
    advance(ms: number) {
      clock += ms;
    },
    async finishOne() {
      pending.shift()?.({ status: "up-to-date", manifestUrl: "u" });
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    },
  };
}

describe("startOtaScheduler", () => {
  it("waits for a host to be online, then checks once", () => {
    const h = harness();
    expect(h.pending).toHaveLength(0);
    h.goOnline();
    expect(h.pending).toHaveLength(1);
    h.goOnline();
    expect(h.pending).toHaveLength(1);
  });

  it("checks again on foreground only after the interval", async () => {
    const h = harness();
    h.goOnline();
    await h.finishOne();
    h.foreground();
    expect(h.pending).toHaveLength(0);
    h.advance(OTA_CHECK_INTERVAL_MS);
    h.foreground();
    expect(h.pending).toHaveLength(1);
  });

  it("stops listening when stopped", async () => {
    const h = harness();
    h.stop();
    h.goOnline();
    expect(h.pending).toHaveLength(0);
  });

  it("decides on auto-apply before the return-to-foreground check starts", async () => {
    const order: string[] = [];
    let decide: (outcome: "reloading" | "continue") => void = () => undefined;
    const h = harness((backgroundMs) => {
      order.push(`decide:${backgroundMs}`);
      return new Promise((resolve) => (decide = resolve));
    });
    h.goOnline();
    await h.finishOne();
    h.change("background");
    h.advance(20 * 60_000);
    h.change("active");
    expect(order).toEqual([`decide:${20 * 60_000}`]);
    // No check while the decision is pending, even when a host comes online meanwhile.
    h.goOnline();
    expect(h.pending).toHaveLength(0);
    decide("continue");
    await Promise.resolve();
    await Promise.resolve();
    expect(h.pending).toHaveLength(1);
  });

  it("starts no check when the app is restarting on the update", async () => {
    const h = harness(async () => "reloading");
    h.goOnline();
    await h.finishOne();
    h.change("background");
    h.advance(20 * 60_000);
    h.change("active");
    await Promise.resolve();
    await Promise.resolve();
    h.goOnline();
    expect(h.pending).toHaveLength(0);
  });

  it("passes only background time, not inactive time", async () => {
    const seen: number[] = [];
    const h = harness(async (backgroundMs) => {
      seen.push(backgroundMs);
      return "continue";
    });
    h.change("inactive");
    h.advance(10 * 60_000);
    h.change("background");
    h.advance(10 * 60_000);
    h.change("inactive");
    h.advance(10 * 60_000);
    h.change("active");
    expect(seen).toEqual([10 * 60_000]);
  });
});
