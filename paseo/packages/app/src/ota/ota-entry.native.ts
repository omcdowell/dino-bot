import { Platform, type AppState } from "react-native";
import * as Updates from "expo-updates";
import type { HostRuntimeStore } from "@/runtime/host-runtime";
import { startOtaScheduler } from "./ota-runtime";
import { syncOtaFromDaemon } from "./ota-sync";

/** Checks the paired daemon for a signed JS update (ota-sync.ts); off unless the build enabled OTA. */
export function startOtaRuntime(
  store: HostRuntimeStore,
  appState: Pick<typeof AppState, "addEventListener">,
): () => void {
  if (!Updates.isEnabled) return () => undefined;
  return startOtaScheduler({
    store,
    appState,
    sync: () =>
      syncOtaFromDaemon({
        // Online hosts first: the daemon the phone is talking to now serves its own release's JS.
        hosts: [...store.getHosts()].sort(
          (a, b) => Number(isOnline(store, b.serverId)) - Number(isOnline(store, a.serverId)),
        ),
        updates: {
          isEnabled: Updates.isEnabled,
          runtimeVersion: Updates.runtimeVersion,
          updateId: Updates.isEmbeddedLaunch ? null : Updates.updateId,
          setUpdateURLAndRequestHeadersOverride: Updates.setUpdateURLAndRequestHeadersOverride,
          checkForUpdateAsync: Updates.checkForUpdateAsync,
          fetchUpdateAsync: async () => {
            const result = await Updates.fetchUpdateAsync();
            return {
              isNew: result.isNew,
              manifest: result.manifest as { id?: string } | undefined,
            };
          },
        },
        fetch: (url, init) => fetch(url, init),
        platform: Platform.OS === "android" ? "android" : "ios",
      }),
    onResult: (result) => {
      if (result.status === "downloaded" || result.status === "refused") {
        console.info("[ota]", JSON.stringify(result));
      }
    },
  });
}

function isOnline(store: HostRuntimeStore, serverId: string): boolean {
  return store.getSnapshot(serverId)?.connectionStatus === "online";
}

/** The running JS update's short id, or null for the bundle built into the app. */
export function runningOtaUpdateLabel(): string | null {
  if (!Updates.isEnabled || Updates.isEmbeddedLaunch || !Updates.updateId) return null;
  return Updates.updateId.slice(0, 8);
}
