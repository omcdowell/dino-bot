import { useCallback, useLayoutEffect, useRef, type ComponentType } from "react";
import type { LayoutChangeEvent, ScrollViewProps } from "react-native";
import { createFollowLatest, type FollowLatest } from "./follow-latest";
import { useListReader, type ListScrollHandle } from "./use-list-reader";

interface LatestCallsScrollViewProps extends Omit<
  ScrollViewProps,
  "onContentSizeChange" | "onLayout" | "onScroll" | "onScrollBeginDrag" | "onScrollEndDrag"
> {
  // Both lists' refs have these methods; their declared types share no common shape.
  ScrollComponent: ComponentType<any>; // eslint-disable-line @typescript-eslint/no-explicit-any
  callCount: number;
}

/** A group's calls: opens at the latest, and follows new ones while its reader is at the end. */
export function LatestCallsScrollView({
  ScrollComponent,
  callCount,
  ...props
}: LatestCallsScrollViewProps) {
  const scrollRef = useRef<ListScrollHandle>(null);
  const followRef = useRef<FollowLatest | null>(null);
  const layoutRef = useRef({ contentHeight: 0, viewportHeight: 0 });
  const { readPosition, scrolledTo, scrollProps } = useListReader({ scrollRef, followRef });

  useLayoutEffect(() => {
    const follow = createFollowLatest({
      readPosition: () => readPosition(layoutRef.current),
      scrollToEnd: () => {
        const { contentHeight, viewportHeight } = layoutRef.current;
        scrollRef.current?.scrollToEnd({ animated: false });
        scrolledTo?.(Math.max(0, contentHeight - viewportHeight));
      },
    });
    followRef.current = follow;
    return () => {
      follow.dispose();
      followRef.current = null;
    };
  }, [readPosition, scrolledTo]);
  useLayoutEffect(() => {
    followRef.current?.setCallCount(callCount);
  }, [callCount]);

  const handleContentSizeChange = useCallback((_width: number, height: number) => {
    layoutRef.current.contentHeight = height;
    followRef.current?.layoutChanged();
  }, []);
  const handleLayout = useCallback((event: LayoutChangeEvent) => {
    layoutRef.current.viewportHeight = event.nativeEvent.layout.height;
    followRef.current?.layoutChanged();
  }, []);

  return (
    <ScrollComponent
      {...props}
      {...scrollProps}
      ref={scrollRef}
      onContentSizeChange={handleContentSizeChange}
      onLayout={handleLayout}
    />
  );
}
