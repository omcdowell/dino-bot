import { useMemo, useRef, type RefObject } from "react";
import type { NativeScrollEvent, NativeSyntheticEvent, ScrollViewProps } from "react-native";
import type { FollowLatest, ListPosition } from "./follow-latest";

export interface ListScrollHandle {
  scrollToEnd: (options?: { animated?: boolean }) => void;
  getScrollableNode: () => unknown;
}

export interface ListReaderInput {
  scrollRef: RefObject<ListScrollHandle | null>;
  followRef: RefObject<FollowLatest | null>;
}

export interface ListReader {
  readPosition: (layout: { contentHeight: number; viewportHeight: number }) => ListPosition | null;
  /** Called after the follower has scrolled the list to this offset. */
  scrolledTo?: (offset: number) => void;
  scrollProps: Pick<
    ScrollViewProps,
    "onScroll" | "onScrollBeginDrag" | "onScrollEndDrag" | "scrollEventThrottle"
  >;
}

type ScrollEvent = NativeSyntheticEvent<NativeScrollEvent>;

/** Native lists only report where they were, so the position is put together from their events. */
export function useListReader({ followRef }: ListReaderInput): ListReader {
  const offsetRef = useRef(0);
  const reportedOffsetRef = useRef(0);
  const isDraggingRef = useRef(false);

  return useMemo(() => {
    const onScroll = (event: ScrollEvent) => {
      const { contentOffset, contentSize, layoutMeasurement } = event.nativeEvent;
      const movedUp = contentOffset.y < reportedOffsetRef.current;
      reportedOffsetRef.current = contentOffset.y;
      // Not up and short of where the follower put the list: a report from before it did so.
      if (!isDraggingRef.current && !movedUp && contentOffset.y < offsetRef.current) return;
      offsetRef.current = contentOffset.y;
      if (contentOffset.y < contentSize.height - layoutMeasurement.height - 1) {
        followRef.current?.readerInput();
      }
    };
    return {
      readPosition: ({ contentHeight, viewportHeight }) =>
        viewportHeight === 0 ? null : { offset: offsetRef.current, contentHeight, viewportHeight },
      scrolledTo: (offset) => {
        offsetRef.current = offset;
      },
      scrollProps: {
        scrollEventThrottle: 16,
        onScroll,
        onScrollBeginDrag: () => {
          isDraggingRef.current = true;
          followRef.current?.readerTouching(true);
        },
        onScrollEndDrag: () => {
          isDraggingRef.current = false;
          followRef.current?.readerTouching(false);
        },
      },
    };
  }, [followRef]);
}
