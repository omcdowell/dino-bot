/**
 * Where the sheet's top edge is taken to be when its content is laid out.
 *
 * Gorhom lays every sheet's content out at the height of its largest size, so at a smaller size the
 * bottom of the content is below the screen. Following the sheet's position would lay the content
 * out on every frame of a drag. This changes at most twice per move instead: to the larger height
 * as the sheet starts to rise, so no empty band shows under the content, and to the exact height
 * once it rests.
 *
 * Positions are distances from the top of the container: a smaller number is a taller sheet.
 */
export interface SheetMotion {
  position: number;
  /** Top edge of the largest size; undefined until the container is measured. */
  highestPosition: number | undefined;
  closedPosition: number | undefined;
  /** Where a running animation ends; undefined when none runs. */
  targetPosition: number | undefined;
  isDragging: boolean;
}

export function nextRestingPosition(current: number | null, motion: SheetMotion): number | null {
  "worklet";
  const { position, highestPosition, closedPosition, targetPosition, isDragging } = motion;
  if (highestPosition === undefined || closedPosition === undefined) return current;
  if (targetPosition !== undefined) {
    if (targetPosition >= closedPosition) return current;
    return current === null ? targetPosition : Math.min(current, targetPosition);
  }
  if (isDragging) {
    return current !== null && position < current ? highestPosition : current;
  }
  return position >= closedPosition ? current : position;
}

/** How much of a content box laid out for the largest size is below the screen. */
export function hiddenContentHeight(
  restingPosition: number | null,
  highestPosition: number | undefined,
): number {
  "worklet";
  if (restingPosition === null || highestPosition === undefined) return 0;
  return Math.max(0, restingPosition - highestPosition);
}
