import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createSaveSchedule } from "./save-schedule";

describe("save schedule (when a device cache writes)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("writes a first copy on the next tick, not after the batch delay", async () => {
    const write = vi.fn();
    const saves = createSaveSchedule(write, 1_000);
    expect(saves.firstCopy("chat-1")).toBe(true);
    saves.soon();
    await vi.advanceTimersByTimeAsync(0);
    expect(write).toHaveBeenCalledTimes(1);
  });

  it("batches later changes: a streaming reply writes once per delay, not per token", async () => {
    const write = vi.fn();
    const saves = createSaveSchedule(write, 1_000);
    for (let token = 0; token < 50; token += 1) {
      saves.later();
      await vi.advanceTimersByTimeAsync(10);
    }
    // 500 ms of tokens: nothing written yet.
    expect(write).toHaveBeenCalledTimes(0);
    await vi.advanceTimersByTimeAsync(500);
    expect(write).toHaveBeenCalledTimes(1);
    for (let token = 0; token < 100; token += 1) {
      saves.later();
      await vi.advanceTimersByTimeAsync(10);
    }
    expect(write).toHaveBeenCalledTimes(2);
  });

  it("a key is a first copy once per session, so later changes to it are batched", () => {
    const saves = createSaveSchedule(vi.fn(), 1_000);
    expect(saves.firstCopy("chat-1")).toBe(true);
    expect(saves.firstCopy("chat-1")).toBe(false);
    saves.markSaved("chat-2");
    expect(saves.firstCopy("chat-2")).toBe(false);
    saves.forget("chat-1");
    expect(saves.firstCopy("chat-1")).toBe(true);
  });

  it("a first copy takes over a batched write already scheduled, and they write once", async () => {
    const write = vi.fn();
    const saves = createSaveSchedule(write, 1_000);
    saves.later();
    saves.soon();
    saves.soon();
    saves.later();
    await vi.advanceTimersByTimeAsync(0);
    expect(write).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(write).toHaveBeenCalledTimes(1);
  });

  it("flush runs a scheduled write now; cancel drops it", async () => {
    const write = vi.fn();
    const saves = createSaveSchedule(write, 1_000);
    await saves.flush();
    expect(write).toHaveBeenCalledTimes(0);
    saves.later();
    expect(saves.scheduled()).toBe(true);
    await saves.flush();
    expect(write).toHaveBeenCalledTimes(1);
    expect(saves.scheduled()).toBe(false);
    saves.later();
    saves.cancel();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(write).toHaveBeenCalledTimes(1);
  });

  it("a failing write does not escape and the next change schedules again", async () => {
    const write = vi.fn(async () => {
      throw new Error("store closed");
    });
    const saves = createSaveSchedule(write, 1_000);
    saves.soon();
    await vi.advanceTimersByTimeAsync(0);
    saves.later();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(write).toHaveBeenCalledTimes(2);
  });
});

describe("save schedule flush at page hide", () => {
  it("runs the write before flush returns, so a synchronous store holds it", () => {
    vi.useFakeTimers();
    const stored: string[] = [];
    const saves = createSaveSchedule(() => {
      stored.push("written");
    }, 2_000);
    saves.later();
    void saves.flush();
    expect(stored).toEqual(["written"]);
    vi.useRealTimers();
  });
});
