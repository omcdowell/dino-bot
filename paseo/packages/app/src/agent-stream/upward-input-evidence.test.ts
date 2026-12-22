/**
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createUpwardInputEvidence } from "./upward-input-evidence";

describe("createUpwardInputEvidence", () => {
  let now = 0;
  let nextId = 1;
  let callbacks = new Map<number, FrameRequestCallback>();

  const renderFrame = (atMs: number) => {
    now = atMs;
    const due = [...callbacks.values()];
    callbacks.clear();
    for (const callback of due) callback(now);
  };

  beforeEach(() => {
    now = 1_000;
    nextId = 1;
    callbacks = new Map();
    vi.spyOn(window.performance, "now").mockImplementation(() => now);
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) => {
      const id = nextId++;
      callbacks.set(id, callback);
      return id;
    });
    vi.spyOn(window, "cancelAnimationFrame").mockImplementation((id) => {
      callbacks.delete(id);
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("is not fresh before any input", () => {
    expect(createUpwardInputEvidence().isFresh()).toBe(false);
  });

  it("outlasts slow frames until the scroll could have been delivered", () => {
    const evidence = createUpwardInputEvidence();
    evidence.mark();
    renderFrame(1_005);
    now = 1_320;
    expect(evidence.isFresh()).toBe(true);
    renderFrame(1_321);
    renderFrame(1_640);
    expect(evidence.isFresh()).toBe(false);
  });

  it("stays fresh for a minimum time when frames are fast", () => {
    const evidence = createUpwardInputEvidence();
    evidence.mark();
    for (const at of [1_008, 1_016, 1_024]) renderFrame(at);
    expect(evidence.isFresh()).toBe(true);
    now = 1_100;
    expect(evidence.isFresh()).toBe(false);
  });

  it("starts over with each input", () => {
    const evidence = createUpwardInputEvidence();
    evidence.mark();
    renderFrame(1_200);
    renderFrame(1_400);
    evidence.mark();
    renderFrame(1_600);
    renderFrame(1_800);
    expect(evidence.isFresh()).toBe(true);
    renderFrame(2_000);
    expect(evidence.isFresh()).toBe(false);
  });

  it("forgets the input and its pending frame when cleared", () => {
    const evidence = createUpwardInputEvidence();
    evidence.mark();
    evidence.clear();
    expect(evidence.isFresh()).toBe(false);
    expect(callbacks.size).toBe(0);
  });
});
