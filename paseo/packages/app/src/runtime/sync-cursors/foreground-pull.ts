import { AppState } from "react-native";
import { pullAllHostSyncCursors } from "./index";

// Apart from index.ts so HostSyncCursors loads without react-native (the daemon e2e runs it).
let foregroundPull: (() => void) | null = null;

/** Contract item 6: on every return to the foreground, pull every connected host once. */
export function startSyncCursorsForegroundPull(): () => void {
  if (foregroundPull) return foregroundPull;
  let last = AppState.currentState;
  const subscription = AppState.addEventListener("change", (next) => {
    if (next === "active" && last !== "active") pullAllHostSyncCursors();
    last = next;
  });
  foregroundPull = () => {
    subscription.remove();
    foregroundPull = null;
  };
  return foregroundPull;
}
