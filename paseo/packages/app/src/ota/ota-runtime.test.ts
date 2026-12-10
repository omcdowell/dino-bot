import { describe, expect, it } from "vitest";
import { OTA_CHECK_INTERVAL_MS, startOtaScheduler } from "./ota-runtime";
import type { OtaSyncResult } from "./ota-sync";

function harness() {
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
});
