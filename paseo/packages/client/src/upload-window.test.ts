import { describe, expect, it } from "vitest";
import {
  UPLOAD_CHUNK_BYTES,
  UPLOAD_WINDOW_INITIAL_BYTES,
  UPLOAD_WINDOW_MAX_BYTES,
  UploadWindow,
  uploadStallTimeoutMs,
} from "./upload-window.js";

/** A link of `rate` bytes/ms and `rtt` ms, fed by the window: returns the window it settles on. */
function simulate(rate: number, rtt: number, total = 4 * 1024 * 1024) {
  let clock = 0;
  const flow = new UploadWindow(0, () => clock);
  const inFlight: Array<{ end: number; ackAt: number }> = [];
  let linkFreeAt = 0;
  let sent = 0;
  let maxQueueMs = 0;
  while (flow.acked < total) {
    while (sent < total && flow.canSend(Math.min(sent + UPLOAD_CHUNK_BYTES, total))) {
      const end = Math.min(sent + UPLOAD_CHUNK_BYTES, total);
      const start = Math.max(clock, linkFreeAt);
      maxQueueMs = Math.max(maxQueueMs, start - clock);
      linkFreeAt = start + (end - sent) / rate;
      inFlight.push({ end, ackAt: linkFreeAt + rtt });
      flow.onSent(end);
      sent = end;
    }
    const next = inFlight.shift()!;
    clock = Math.max(clock, next.ackAt);
    flow.onAck(next.end);
  }
  return { window: flow.window(), ms: clock, maxQueueMs };
}

describe("UploadWindow (R11)", () => {
  it("starts at two chunks and always lets one chunk go", () => {
    const flow = new UploadWindow(0, () => 0);
    expect(flow.window()).toBe(UPLOAD_WINDOW_INITIAL_BYTES);
    expect(flow.canSend(UPLOAD_CHUNK_BYTES)).toBe(true);
    flow.onSent(UPLOAD_CHUNK_BYTES);
    expect(flow.canSend(2 * UPLOAD_CHUNK_BYTES)).toBe(true);
    flow.onSent(2 * UPLOAD_CHUNK_BYTES);
    expect(flow.canSend(3 * UPLOAD_CHUNK_BYTES)).toBe(false);
  });

  it("resumes from the daemon's offset", () => {
    const flow = new UploadWindow(300_000, () => 0);
    expect(flow.acked).toBe(300_000);
    expect(flow.canSend(300_000 + UPLOAD_CHUNK_BYTES)).toBe(true);
  });

  it("on bad3g (750 kbit/s, 300 ms) fills the link and keeps the queue under 1 RTT", () => {
    const rate = 750_000 / 8 / 1000; // bytes per ms
    const { window, ms, maxQueueMs } = simulate(rate, 300, 800 * 1024);
    const ideal = (800 * 1024) / rate;
    expect(ms).toBeLessThan(ideal * 1.25 + 600);
    expect(maxQueueMs).toBeLessThan(300);
    expect(window).toBeGreaterThan(rate * 300);
  });

  it("grows to fill a fast link and stops at 1 MB", () => {
    const { window } = simulate(100_000, 20, 64 * 1024 * 1024);
    expect(window).toBe(UPLOAD_WINDOW_MAX_BYTES);
  });

  it("stall timeout is 15-60 s, 8 x RTT between", () => {
    expect(uploadStallTimeoutMs(null)).toBe(15_000);
    expect(uploadStallTimeoutMs(3_000)).toBe(24_000);
    expect(uploadStallTimeoutMs(20_000)).toBe(60_000);
  });
});
