const MIN_EVIDENCE_MS = 100;
// The browser applies a wheel, key or touch scroll while preparing a later frame and fires its
// `scroll` event before that frame's animation callbacks. The first callback after the input may
// belong to the frame that delivered the input, so the scroll precedes the second; one to spare.
const FRAMES_TO_DELIVER_SCROLL = 3;

/**
 * Remembers that the reader has just tried to scroll up, until the browser has had the chance to
 * deliver the scroll. Time alone cannot tell: on a busy page the next frame can be hundreds of
 * milliseconds away, and a forgotten input lets following output pull the reader back down.
 */
export interface UpwardInputEvidence {
  mark: () => void;
  clear: () => void;
  isFresh: () => boolean;
}

export function createUpwardInputEvidence(): UpwardInputEvidence {
  let minimumUntil = 0;
  let framesLeft = 0;
  let pendingFrame: number | null = null;

  const countFrame = () => {
    framesLeft -= 1;
    pendingFrame = framesLeft > 0 ? window.requestAnimationFrame(countFrame) : null;
  };

  const clear = () => {
    if (pendingFrame !== null) {
      window.cancelAnimationFrame(pendingFrame);
    }
    pendingFrame = null;
    framesLeft = 0;
    minimumUntil = 0;
  };

  return {
    mark: () => {
      minimumUntil = window.performance.now() + MIN_EVIDENCE_MS;
      framesLeft = FRAMES_TO_DELIVER_SCROLL;
      pendingFrame ??= window.requestAnimationFrame(countFrame);
    },
    clear,
    isFresh: () => framesLeft > 0 || window.performance.now() < minimumUntil,
  };
}
