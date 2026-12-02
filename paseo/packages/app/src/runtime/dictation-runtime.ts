import type { AppState } from "react-native";
import type { HostRuntimeStore } from "@/runtime/host-runtime";
import type { DictationStreamClient } from "@/dictation/dictation-stream-sender";
import type { DictationVault } from "@/dictation/dictation-vault";

type DictationRuntimeStore = Pick<
  HostRuntimeStore,
  "getClient" | "listServerIds" | "getSnapshot" | "subscribeAll"
>;
type DictationRuntimeVault = Pick<
  DictationVault,
  "configure" | "hydrate" | "hostOnline" | "checkpoint"
>;

/**
 * Connects the dictation vault to the app: it finishes on the host's current client (which
 * changes on a route switch), loads what an earlier run left, retries a host's failed dictations
 * when it comes back online, and saves recorded audio when the app goes to the background.
 */
export function startDictationRuntime(
  store: DictationRuntimeStore,
  vault: DictationRuntimeVault,
  appState: Pick<typeof AppState, "addEventListener">,
): () => void {
  vault.configure({
    getClient: (serverId) => store.getClient(serverId) as DictationStreamClient | null,
  });
  const isOnline = (serverId: string) => store.getSnapshot(serverId)?.connectionStatus === "online";
  const retryOnlineHosts = () => {
    for (const serverId of store.listServerIds()) {
      if (isOnline(serverId)) vault.hostOnline(serverId);
    }
  };
  void vault.hydrate().then(retryOnlineHosts);

  const onlineByServer = new Map<string, boolean>();
  const unsubscribeHosts = store.subscribeAll(() => {
    for (const serverId of store.listServerIds()) {
      const online = isOnline(serverId);
      if (online && onlineByServer.get(serverId) !== true) vault.hostOnline(serverId);
      onlineByServer.set(serverId, online);
    }
  });
  const subscription = appState.addEventListener("change", (state) => {
    if (state === "background" || state === "inactive") void vault.checkpoint();
    if (state === "active") retryOnlineHosts();
  });
  return () => {
    unsubscribeHosts();
    subscription.remove();
  };
}
