import { describe, expect, it, vi } from "vitest";
import { PhoneBudget } from "./phone-budget";

function cache(budget: PhoneBudget, name: string, cls: "body" | "image" | "log", bytes: number) {
  const state = { bytes, trims: [] as number[] };
  budget.register(name, cls, {
    usedBytes: () => state.bytes,
    trimTo: (maxBytes) => {
      state.trims.push(maxBytes);
      const before = state.bytes;
      state.bytes = Math.min(state.bytes, maxBytes);
      budget.recordEviction({ class: cls, what: name, count: 1, bytes: before - state.bytes });
    },
  });
  return state;
}

describe("PhoneBudget (R10)", () => {
  it("trims bodies, then images, before a chat log evicts, and says what went", async () => {
    vi.spyOn(console, "info").mockImplementation(() => undefined);
    const budget = new PhoneBudget(
      () => 1000,
      () => 42,
    );
    const bodies = cache(budget, "bodies", "body", 300);
    const images = cache(budget, "images", "image", 300);
    cache(budget, "replica", "log", 300);

    // The log grows to 600: 200 over, all of it taken from the bodies.
    await budget.reclaimFor("replica", 600);
    expect(bodies.bytes).toBe(100);
    expect(images.bytes).toBe(300);
    expect(budget.allowance("replica")).toBe(600);

    // Growing to 800: the rest of the bodies, then 100 from the images.
    await budget.reclaimFor("replica", 800);
    expect(bodies.bytes).toBe(0);
    expect(images.bytes).toBe(200);
    expect(budget.getLastEvictions()).toEqual([
      { class: "body", what: "bodies", count: 1, bytes: 200, at: 42 },
      { class: "body", what: "bodies", count: 1, bytes: 100, at: 42 },
      { class: "image", what: "images", count: 1, bytes: 100, at: 42 },
    ]);
  });

  it("never trims the asking class or a dearer one", async () => {
    const budget = new PhoneBudget(() => 1000);
    const log = cache(budget, "replica", "log", 900);
    const bodies = cache(budget, "bodies", "body", 50);
    await budget.reclaimFor("bodies", 400);
    expect(log.trims).toEqual([]);
    expect(bodies.trims).toEqual([]);
    expect(budget.allowance("bodies")).toBe(100);
  });
});
