import type { DroppedItem, FileDropSink } from "./types";

/**
 * Hands one drop to the registered sink. Every drop surface (web DOM, desktop paths, iOS) ends
 * here, so a blocked zone (disabled, or its composer busy submitting) refuses every kind alike.
 * Returns whether the sink took the drop.
 */
export function deliverDrop(input: {
  items: readonly DroppedItem[];
  sink: FileDropSink | null;
  blocked: boolean;
}): boolean {
  if (input.blocked || !input.sink || input.items.length === 0) return false;
  input.sink.onDroppedItems([...input.items]);
  return true;
}
