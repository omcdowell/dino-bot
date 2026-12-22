import type { CSSProperties, ReactNode } from "react";

const STYLE_ID = "paseo-bottom-sheet-host";
const HOST_STYLE: CSSProperties = { display: "contents" };

/**
 * Gorhom parks an opening sheet below the screen inside an `overflow: hidden` container. Hidden
 * overflow is still a scroll container: focusing a field in the parked sheet (autofocus, Tab)
 * scrolls the container to reveal it, and the sheet then animates to its snap point on top of that
 * offset and rests too high. `clip` cuts the overflow off without making it scrollable. Gorhom sets
 * the overflow inline after any style we can pass, hence `!important`; a browser without `clip`
 * ignores the rule and keeps `hidden`.
 */
const HOST_CSS = `[data-bottom-sheet-host] > * { overflow: clip !important; }`;

export function SheetHost({ children }: { children?: ReactNode }) {
  return (
    <div data-bottom-sheet-host style={HOST_STYLE}>
      <style href={STYLE_ID} precedence="default">
        {HOST_CSS}
      </style>
      {children}
    </div>
  );
}
