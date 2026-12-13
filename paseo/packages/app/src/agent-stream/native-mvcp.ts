import type { BottomAnchorMode } from "./bottom-anchor-controller";

// maintainVisibleContentPosition keeps the rows you are reading in place when rows are added or grow
// below them. Only a detached list (scrolled up into history) needs it. A list pinned to the bottom of
// an inverted FlatList stays at offset 0 and shows new rows by itself. With the prop on, a row added at
// the bottom made iOS jump the offset by the row's height and animate back to 0. A late event of that
// animation, after the anchor had verified the bottom, read as the user scrolling away: the anchor
// detached and the next shift left the list about 60 px short of the end with the scroll-to-bottom
// button showing (ios-sim r6-mermaid, about half of the runs after other checks). Android's prop also
// ignores the inversion transform and fought the anchor's offset-zero correction while the live
// header grew.
export function nativeMaintainVisibleContentPosition<T>(
  mode: BottomAnchorMode,
  config: T,
): T | undefined {
  return mode === "sticky-bottom" ? undefined : config;
}
