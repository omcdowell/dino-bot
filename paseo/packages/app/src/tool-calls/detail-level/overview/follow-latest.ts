/** The list can rest a fraction of a pixel short of its end. */
const END_TOLERANCE_PX = 1;
/** Frames without movement before a scroll by the reader counts as over. */
const FRAMES_AT_REST = 3;

export interface ListPosition {
  offset: number;
  contentHeight: number;
  viewportHeight: number;
}

export interface FollowLatestList {
  /** Where the list is now, or null while it is not laid out. */
  readPosition: () => ListPosition | null;
  scrollToEnd: () => void;
}

export interface FollowLatest {
  setCallCount: (count: number) => void;
  /** The list's content or its visible height changed. */
  layoutChanged: () => void;
  /** The reader did something that can scroll the list; it may not have moved yet. */
  readerInput: () => void;
  /** The reader's finger is on the list (true) or has left it (false). */
  readerTouching: (touching: boolean) => void;
  dispose: () => void;
}

function endOffset(position: ListPosition): number {
  return Math.max(0, position.contentHeight - position.viewportHeight);
}

/**
 * Keeps a list of calls at its latest call for as long as its reader is there.
 *
 * Whether the reader is at the end is read from the list, never remembered: when calls arrive, the
 * reader was at the end if the list is still where the end was before they arrived. Neither
 * growing content nor scrolling to the end can look like scrolling up that way, and content the
 * reader opened inside a row is not a new call, so it does not move the list.
 *
 * A scroll by the reader shows in the position only once the browser has drawn it, which on a busy
 * page can be long after the input. Until that scroll has come to rest nothing is decided, and it
 * is then judged against the end as it was when it began.
 */
export function createFollowLatest(list: FollowLatestList): FollowLatest {
  let callCount = 0;
  let settled: (ListPosition & { callCount: number }) | null = null;
  let isTouching = false;
  let frame: number | null = null;
  let framesAtRest = 0;
  let lastOffset: number | null = null;

  const decide = () => {
    const position = list.readPosition();
    if (!position) return;
    const end = endOffset(position);
    const wasAtEnd =
      !settled || position.offset >= Math.min(endOffset(settled), end) - END_TOLERANCE_PX;
    const contentChanged = settled?.contentHeight !== position.contentHeight;
    const hasNewCalls = contentChanged && settled?.callCount !== callCount;
    const viewportChanged = settled?.viewportHeight !== position.viewportHeight;
    settled = {
      ...position,
      // Rows can be counted before they are laid out: they stay new until the content has grown.
      callCount: settled && !contentChanged ? settled.callCount : callCount,
    };
    if (wasAtEnd && (hasNewCalls || viewportChanged) && position.offset < end) {
      list.scrollToEnd();
    }
  };

  const watchFrame = () => {
    frame = null;
    const offset = list.readPosition()?.offset ?? null;
    framesAtRest = offset === lastOffset ? framesAtRest + 1 : 0;
    lastOffset = offset;
    if (isTouching || framesAtRest < FRAMES_AT_REST) {
      frame = requestAnimationFrame(watchFrame);
      return;
    }
    decide();
  };

  const readerInput = () => {
    framesAtRest = 0;
    if (frame !== null) return;
    lastOffset = list.readPosition()?.offset ?? null;
    frame = requestAnimationFrame(watchFrame);
  };

  return {
    setCallCount: (count) => {
      callCount = count;
    },
    layoutChanged: () => {
      if (frame === null) decide();
    },
    readerInput,
    readerTouching: (touching) => {
      isTouching = touching;
      readerInput();
    },
    dispose: () => {
      if (frame !== null) cancelAnimationFrame(frame);
      frame = null;
      isTouching = false;
      settled = null;
    },
  };
}
