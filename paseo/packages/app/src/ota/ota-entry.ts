import type { AppState } from "react-native";
import type { HostRuntimeStore } from "@/runtime/host-runtime";

/** Web and desktop: no expo-updates; the daemon serves the web UI directly. */
export function startOtaRuntime(
  _store: HostRuntimeStore,
  _appState: Pick<typeof AppState, "addEventListener">,
): () => void {
  return () => undefined;
}

/** The running JS update's short id, or null for the bundle built into the app. */
export function runningOtaUpdateLabel(): string | null {
  return null;
}
