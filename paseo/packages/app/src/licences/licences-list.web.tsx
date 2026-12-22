/**
 * React Native Web's FlatList knows only the rows it has drawn, so a jump to the end lands on the
 * end of those and draws ten more; any further rows wait for the browser to be idle. The
 * virtualizer estimates every row up front, so a jump lands at the real end and draws it at once.
 */
import { useCallback, useMemo, useRef, type CSSProperties } from "react";
import { useVirtualizer } from "@tanstack/react-virtual";
import { SPACING } from "@/styles/theme";
import type { LicencesListProps } from "./licences-list.types";

// Row height at the default font size with no wrapped line; a drawn row is measured.
const ROW_BASE_HEIGHT = 57;
const COPYRIGHT_LINE_HEIGHT = 16;

const scrollStyle: CSSProperties = {
  flex: 1,
  minHeight: 0,
  overflowX: "hidden",
  overflowY: "auto",
};
const contentStyle: CSSProperties = {
  paddingLeft: SPACING[4],
  paddingRight: SPACING[4],
  paddingBottom: SPACING[8],
};

export function LicencesList({ rows, renderRow }: LicencesListProps) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const getScrollElement = useCallback(() => scrollRef.current, []);
  const getItemKey = useCallback((index: number) => rows[index].key, [rows]);
  const estimateSize = useCallback(
    (index: number) => ROW_BASE_HEIGHT + rows[index].copyright.length * COPYRIGHT_LINE_HEIGHT,
    [rows],
  );
  const virtualizer = useVirtualizer({
    count: rows.length,
    getScrollElement,
    getItemKey,
    estimateSize,
    overscan: 10,
  });
  const drawn = virtualizer.getVirtualItems();
  const height = virtualizer.getTotalSize();
  const top = drawn[0]?.start ?? 0;
  const spaceStyle = useMemo(() => ({ height }), [height]);
  const drawnStyle = useMemo(() => ({ transform: `translateY(${top}px)` }), [top]);
  return (
    <div ref={scrollRef} style={scrollStyle} data-testid="licences-list">
      <div style={contentStyle}>
        <div style={spaceStyle}>
          <div style={drawnStyle}>
            {drawn.map(({ key, index }) => (
              <div key={key} data-index={index} ref={virtualizer.measureElement}>
                {renderRow(rows[index])}
              </div>
            ))}
          </div>
        </div>
      </div>
    </div>
  );
}
