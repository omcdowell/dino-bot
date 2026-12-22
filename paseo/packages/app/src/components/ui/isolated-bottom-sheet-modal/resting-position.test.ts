import { describe, expect, it } from "vitest";
import { hiddenContentHeight, nextRestingPosition, type SheetMotion } from "./resting-position";

// An 844 px container with sizes 60% and 95%.
const CLOSED = 844;
const SMALL = 338;
const LARGE = 42;

function motion(input: Partial<SheetMotion>): SheetMotion {
  return {
    position: CLOSED,
    highestPosition: LARGE,
    closedPosition: CLOSED,
    targetPosition: undefined,
    isDragging: false,
    ...input,
  };
}

/** Feeds the moves in order and returns the resting position after each. */
function replay(start: number | null, moves: Partial<SheetMotion>[]): (number | null)[] {
  let current = start;
  return moves.map((move) => (current = nextRestingPosition(current, motion(move))));
}

describe("nextRestingPosition", () => {
  it("takes the opening size as soon as the sheet starts to open", () => {
    expect(
      replay(null, [{}, { targetPosition: SMALL }, { position: 500, targetPosition: SMALL }]),
    ).toEqual([null, SMALL, SMALL]);
  });

  it("lays out once when a drag enlarges the sheet, not on every frame", () => {
    expect(
      replay(SMALL, [
        { position: 337, isDragging: true },
        { position: 250, isDragging: true },
        { position: 150, isDragging: true },
        { position: 150, targetPosition: LARGE },
        { position: 80, targetPosition: LARGE },
        { position: LARGE },
      ]),
    ).toEqual([LARGE, LARGE, LARGE, LARGE, LARGE, LARGE]);
  });

  it("keeps the larger layout until a shrinking sheet rests", () => {
    expect(
      replay(LARGE, [
        { position: 100, isDragging: true },
        { position: 200, targetPosition: SMALL },
        { position: SMALL },
      ]),
    ).toEqual([LARGE, LARGE, SMALL]);
  });

  it("returns to the small size after a drag that springs back", () => {
    expect(
      replay(SMALL, [
        { position: 300, isDragging: true },
        { position: 300, targetPosition: SMALL },
        { position: SMALL },
      ]),
    ).toEqual([LARGE, LARGE, SMALL]);
  });

  it("does not lay out again while the sheet closes", () => {
    expect(
      replay(SMALL, [
        { position: 400, isDragging: true },
        { position: 600, targetPosition: CLOSED },
        { position: CLOSED },
      ]),
    ).toEqual([SMALL, SMALL, SMALL]);
  });
});

describe("hiddenContentHeight", () => {
  it("is the difference between the resting and the largest size", () => {
    expect(hiddenContentHeight(SMALL, LARGE)).toBe(SMALL - LARGE);
    expect(hiddenContentHeight(LARGE, LARGE)).toBe(0);
    expect(hiddenContentHeight(null, LARGE)).toBe(0);
    expect(hiddenContentHeight(SMALL, undefined)).toBe(0);
  });
});
