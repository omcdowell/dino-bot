import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createFollowLatest } from "./follow-latest";

const VIEWPORT = 100;
const ROW = 32;

let frames: Map<number, () => void>;
let nextFrameId: number;

function drawFrames(count: number) {
  for (let index = 0; index < count; index += 1) {
    const due = [...frames.values()];
    frames.clear();
    for (const callback of due) callback();
  }
}

beforeEach(() => {
  frames = new Map();
  nextFrameId = 1;
  vi.stubGlobal("requestAnimationFrame", (callback: () => void) => {
    frames.set(nextFrameId, callback);
    return nextFrameId++;
  });
  vi.stubGlobal("cancelAnimationFrame", (id: number) => frames.delete(id));
});
afterEach(() => vi.unstubAllGlobals());

function openList(calls: number) {
  const list = { offset: 0, contentHeight: calls * ROW, viewportHeight: VIEWPORT };
  const end = () => Math.max(0, list.contentHeight - list.viewportHeight);
  const follow = createFollowLatest({
    readPosition: () => ({ ...list }),
    scrollToEnd: () => {
      list.offset = end();
    },
  });
  let callCount = calls;
  follow.setCallCount(calls);
  follow.layoutChanged();
  return {
    list,
    end,
    follow,
    addCall: () => {
      callCount += 1;
      follow.setCallCount(callCount);
      list.contentHeight += ROW;
      follow.layoutChanged();
    },
  };
}

describe("createFollowLatest", () => {
  it("opens at the latest call and follows new ones", () => {
    const { list, end, addCall } = openList(10);
    expect(list.offset).toBe(end());
    addCall();
    expect(list.offset).toBe(end());
  });

  it("stays put after the reader has scrolled up, and follows again from the end", () => {
    const { list, end, addCall } = openList(10);
    list.offset -= 10;
    const reading = list.offset;
    addCall();
    addCall();
    expect(list.offset).toBe(reading);
    list.offset = end();
    addCall();
    expect(list.offset).toBe(end());
  });

  it("does not lose a scroll the page has yet to draw", () => {
    const { list, follow, addCall } = openList(10);
    const start = list.offset;
    follow.readerInput();
    addCall();
    expect(list.offset).toBe(start);
    drawFrames(1);
    list.offset = start - 60;
    addCall();
    drawFrames(10);
    expect(list.offset).toBe(start - 60);
  });

  it("catches up when the reader's input did not move the list", () => {
    const { list, end, follow, addCall } = openList(10);
    follow.readerInput();
    addCall();
    drawFrames(10);
    expect(list.offset).toBe(end());
  });

  it("follows again when a scroll down reaches the end as it was when the scroll began", () => {
    const { list, end, follow, addCall } = openList(10);
    const oldEnd = end();
    list.offset = 0;
    follow.readerInput();
    list.offset = oldEnd / 2;
    drawFrames(1);
    addCall();
    list.offset = oldEnd;
    drawFrames(10);
    expect(list.offset).toBe(end());
  });

  it("waits for as long as a finger is on the list", () => {
    const { list, end, follow, addCall } = openList(10);
    const start = list.offset;
    follow.readerTouching(true);
    addCall();
    drawFrames(100);
    expect(list.offset).toBe(start);
    follow.readerTouching(false);
    drawFrames(10);
    expect(list.offset).toBe(end());
  });

  it("does not move when the reader opens a row", () => {
    const { list, follow, addCall } = openList(10);
    const start = list.offset;
    list.contentHeight += 200;
    follow.layoutChanged();
    addCall();
    expect(list.offset).toBe(start);
  });

  it("stays at the end when the list becomes taller or shorter", () => {
    const { list, end, follow } = openList(10);
    list.viewportHeight = 60;
    follow.layoutChanged();
    expect(list.offset).toBe(end());
    list.viewportHeight = 150;
    list.offset = end();
    follow.layoutChanged();
    expect(list.offset).toBe(end());
  });

  it("follows a call that was counted before it was laid out", () => {
    const { list, end, follow } = openList(10);
    follow.setCallCount(11);
    follow.layoutChanged();
    list.contentHeight += ROW;
    follow.layoutChanged();
    expect(list.offset).toBe(end());
  });
});
