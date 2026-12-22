import type { AppState } from "react-native";
import type { HostRuntimeStore } from "@/runtime/host-runtime";
import type { OtaSyncResult } from "./ota-sync";
import { BackgroundTimer } from "./ota-auto-apply";

/** At most one check per this long, except the first after start (a fix should land promptly). */
export const OTA_CHECK_INTERVAL_MS = 15 * 60 * 1000;

type OtaRuntimeStore = Pick<HostRuntimeStore, "listServerIds" | "getSnapshot" | "subscribeAll">;

/**
 * When to look for an OTA update: once a host is online, and again when the app comes back to the
 * foreground, never more than once per OTA_CHECK_INTERVAL_MS and never two at a time.
 *
 * `onForeground` runs first on every return to `active`, with the time spent in `background`
 * (ota-auto-apply.ts). No check starts until it settles; if it answers "reloading" (the JS is
 * restarting on a downloaded update), none starts at all.
 */
export function startOtaScheduler(input: {
  store: OtaRuntimeStore;
  appState: Pick<typeof AppState, "addEventListener">;
  sync: () => Promise<OtaSyncResult>;
  now?: () => number;
  onResult?: (result: OtaSyncResult) => void;
  onForeground?: (backgroundMs: number) => Promise<"reloading" | "continue">;
}): () => void {
  const now = input.now ?? Date.now;
  let lastStartedAt: number | null = null;
  let running = false;
  let stopped = false;
  let deciding = false;
  let reloading = false;
  const background = new BackgroundTimer(now);

  const anyOnline = () =>
    input.store
      .listServerIds()
      .some((serverId) => input.store.getSnapshot(serverId)?.connectionStatus === "online");

  const maybeSync = () => {
    if (stopped || running || deciding || reloading || !anyOnline()) return;
    if (lastStartedAt !== null && now() - lastStartedAt < OTA_CHECK_INTERVAL_MS) return;
    running = true;
    lastStartedAt = now();
    void input
      .sync()
      .then((result) => input.onResult?.(result))
      .catch(() => undefined)
      .finally(() => {
        running = false;
      });
  };

  const unsubscribe = input.store.subscribeAll(maybeSync);
  const subscription = input.appState.addEventListener("change", (state) => {
    const backgroundMs = background.change(state);
    if (backgroundMs === null) return;
    const onForeground = input.onForeground;
    if (!onForeground || deciding) {
      maybeSync();
      return;
    }
    deciding = true;
    void decideThenSync(onForeground, backgroundMs);
  });

  async function decideThenSync(
    onForeground: (backgroundMs: number) => Promise<"reloading" | "continue">,
    backgroundMs: number,
  ): Promise<void> {
    const outcome = await onForeground(backgroundMs).catch(() => "continue" as const);
    deciding = false;
    reloading = outcome === "reloading";
    maybeSync();
  }
  maybeSync();
  return () => {
    stopped = true;
    unsubscribe();
    subscription.remove();
  };
}
