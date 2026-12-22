import { useEffect, useMemo } from "react";
import type { ListReader, ListReaderInput } from "./use-list-reader";

const NO_SCROLL_PROPS = {};
const PASSIVE = { passive: true } as const;

/** Reads the list's position from the page itself, which is current even before a scroll event. */
export function useListReader({ scrollRef, followRef }: ListReaderInput): ListReader {
  useEffect(() => {
    const node: unknown = scrollRef.current?.getScrollableNode();
    if (!(node instanceof HTMLElement)) return;

    const onInput = () => followRef.current?.readerInput();
    const onScroll = () => {
      const isAtEnd = node.scrollHeight - node.clientHeight - node.scrollTop <= 1;
      // The follower's own scroll arrives at the end; anything short of it is the reader's.
      if (!isAtEnd) onInput();
    };
    let releaseTouch = () => {};
    const onTouchStart = (event: TouchEvent) => {
      releaseTouch();
      const { target } = event;
      const onTouchEnd = (end: TouchEvent) => {
        if (end.touches.length === 0) releaseTouch();
      };
      // A touch reports to the element it began on, even after that has left the page.
      target?.addEventListener("touchend", onTouchEnd as EventListener, PASSIVE);
      target?.addEventListener("touchcancel", onTouchEnd as EventListener, PASSIVE);
      followRef.current?.readerTouching(true);
      releaseTouch = () => {
        target?.removeEventListener("touchend", onTouchEnd as EventListener);
        target?.removeEventListener("touchcancel", onTouchEnd as EventListener);
        releaseTouch = () => {};
        followRef.current?.readerTouching(false);
      };
    };

    node.addEventListener("scroll", onScroll, PASSIVE);
    node.addEventListener("wheel", onInput, PASSIVE);
    node.addEventListener("pointerdown", onInput, PASSIVE);
    node.addEventListener("touchstart", onTouchStart, PASSIVE);
    // Scroll keys go to whichever list was last used, not only to a focused one.
    window.addEventListener("keydown", onInput, { capture: true, passive: true });
    return () => {
      releaseTouch();
      node.removeEventListener("scroll", onScroll);
      node.removeEventListener("wheel", onInput);
      node.removeEventListener("pointerdown", onInput);
      node.removeEventListener("touchstart", onTouchStart);
      window.removeEventListener("keydown", onInput, { capture: true });
    };
  }, [followRef, scrollRef]);

  return useMemo(
    () => ({
      readPosition: () => {
        const node: unknown = scrollRef.current?.getScrollableNode();
        if (!(node instanceof HTMLElement) || node.clientHeight === 0) return null;
        return {
          offset: node.scrollTop,
          contentHeight: node.scrollHeight,
          viewportHeight: node.clientHeight,
        };
      },
      scrollProps: NO_SCROLL_PROPS,
    }),
    [scrollRef],
  );
}
