import { getIsElectron } from "@/constants/platform";

/**
 * Registers public/sw.js, which makes the daemon-served web UI an installable PWA (R6). Browsers
 * only allow it in a secure context (HTTPS or localhost). Not in Electron, which ships its own
 * files, and not in development, where a cached shell would hide reloads.
 */
export function registerServiceWorker(): void {
  if (__DEV__ || getIsElectron()) return;
  if (typeof window === "undefined" || !window.isSecureContext) return;
  if (!("serviceWorker" in navigator)) return;
  navigator.serviceWorker.register("/sw.js").catch((error: unknown) => {
    console.warn("[pwa] Service worker registration failed", error);
  });
}
