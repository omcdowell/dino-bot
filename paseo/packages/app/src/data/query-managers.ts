import { focusManager } from "@tanstack/react-query";
import { AppState } from "react-native";
import { isWeb } from "@/constants/platform";

/**
 * G12 (R10): TanStack's focus is the app being in the foreground. React Native has no window
 * events, so without this it stays at its default forever. The web build keeps TanStack's own
 * visibilitychange listener. Online state is set by the network monitor (runtime/network-monitor),
 * which owns NetInfo.
 */
export function startQueryManagers(): void {
  if (isWeb) return;
  focusManager.setEventListener((setFocused) => {
    const subscription = AppState.addEventListener("change", (state) => {
      setFocused(state === "active");
    });
    return () => subscription.remove();
  });
}
