import { useSyncExternalStore } from "react";
import { Platform, type AppState } from "react-native";
import AsyncStorage from "@react-native-async-storage/async-storage";
import * as Updates from "expo-updates";
import type { HostRuntimeStore } from "@/runtime/host-runtime";
import { dictationVault } from "@/dictation/dictation-vault";
import { flushDraftPersistStorage, hasUnsavedDraftWrites } from "@/stores/draft-store";
import { flushOutbox, hasUnsavedOutboxRecords } from "@/stores/outbox-store";
import { useSessionStore } from "@/stores/session-store";
import {
  decideOtaAutoApply,
  otaAutoApplyLogLine,
  type OtaAutoApplyDecision,
  type OtaReloadGuard,
} from "./ota-auto-apply";
import { startOtaScheduler } from "./ota-runtime";
import { pendingUpdateAfter, syncOtaFromDaemon } from "./ota-sync";
import { heldOtaReloadGuards } from "./reload-guards";

/**
 * The downloaded update waiting for the next cold start (Settings → About), or null. It lives only
 * as long as this JS process: after a cold start the update either runs or the next sync finds it.
 */
let pendingUpdateId: string | null = null;
const pendingListeners = new Set<() => void>();

function setPendingUpdateId(next: string | null): void {
  if (next === pendingUpdateId) return;
  pendingUpdateId = next;
  for (const listener of pendingListeners) listener();
}

function subscribePending(listener: () => void): () => void {
  pendingListeners.add(listener);
  return () => {
    pendingListeners.delete(listener);
  };
}

function runningUpdateId(): string | null {
  return Updates.isEmbeddedLaunch ? null : (Updates.updateId ?? null);
}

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
          updateId: runningUpdateId(),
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
        storage: AsyncStorage,
      }),
    onForeground: autoApplyOnReturn,
    onResult: (result) => {
      setPendingUpdateId(pendingUpdateAfter(pendingUpdateId, result, runningUpdateId()));
      if (
        result.status === "downloaded" ||
        result.status === "refused" ||
        result.status === "interrupted"
      ) {
        console.info("[ota]", JSON.stringify(result));
      }
    },
  });
}

/** Work a restart of the JS would lose right now (ota-auto-apply.ts, OtaReloadGuard). */
function currentReloadGuards(): OtaReloadGuard[] {
  const guards = new Set(heldOtaReloadGuards());
  if (dictationVault.hasWorkAReloadWouldLose()) guards.add("dictation");
  if (hasUnsavedOutboxRecords()) guards.add("outbox-saving");
  if (hasUnsavedDraftWrites()) guards.add("draft-saving");
  const sessions = Object.values(useSessionStore.getState().sessions);
  if (sessions.some((session) => [...session.queuedMessages.values()].some((q) => q.length > 0))) {
    guards.add("client-queue");
  }
  return [...guards];
}

function decideNow(backgroundMs: number): OtaAutoApplyDecision {
  return decideOtaAutoApply({
    platform: Platform.OS,
    backgroundMs,
    readyUpdateId: pendingUpdateId,
    guards: currentReloadGuards(),
  });
}

function logDecision(decision: OtaAutoApplyDecision): void {
  const line = otaAutoApplyLogLine(decision);
  if (line) console.info("[ota]", line);
}

/**
 * Back in the foreground: restart on the READY update after a long enough time away, unless that
 * would lose work. Saves still on their way to disk are awaited first, then everything is checked
 * again, so a save that failed meanwhile still holds the restart off.
 */
async function autoApplyOnReturn(backgroundMs: number): Promise<"reloading" | "continue"> {
  const first = decideNow(backgroundMs);
  if (!first.apply) {
    logDecision(first);
    return "continue";
  }
  await Promise.all([flushDraftPersistStorage(), flushOutbox(), dictationVault.flush()]);
  const decision = decideNow(backgroundMs);
  logDecision(decision);
  if (!decision.apply) return "continue";
  try {
    await applyPendingOtaUpdate();
    return "reloading";
  } catch (error) {
    console.info(
      "[ota]",
      `auto-apply failed: ${error instanceof Error ? error.message : String(error)}`,
    );
    return "continue";
  }
}

function isOnline(store: HostRuntimeStore, serverId: string): boolean {
  return store.getSnapshot(serverId)?.connectionStatus === "online";
}

/** The running JS update's short id, or null for the bundle built into the app. */
export function runningOtaUpdateLabel(): string | null {
  if (!Updates.isEnabled || Updates.isEmbeddedLaunch || !Updates.updateId) return null;
  return Updates.updateId.slice(0, 8);
}

/** Short id of a downloaded update that runs at the next start, or null; re-renders on change. */
export function usePendingOtaUpdateLabel(): string | null {
  const id = useSyncExternalStore(subscribePending, () => pendingUpdateId);
  return id ? id.slice(0, 8) : null;
}

/**
 * Restarts the JS now, on the newest downloaded update: the About button, and autoApplyOnReturn
 * after OTA_AUTO_APPLY_AFTER_BACKGROUND_MS away when nothing would be lost.
 */
export async function applyPendingOtaUpdate(): Promise<void> {
  await Updates.reloadAsync();
}
