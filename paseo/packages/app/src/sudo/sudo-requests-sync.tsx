import { useEffect } from "react";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { useHostFeature } from "@/runtime/host-features";
import { useHostRuntimeIsConnected } from "@/runtime/host-runtime";
import { useSudoRequestsStore } from "./sudo-requests-store";

/**
 * Keeps one host's open sudo requests in the store while it is connected. Mount once per host,
 * next to PluginCatalogSync.
 */
export function SudoRequestsSync({ serverId, client }: { serverId: string; client: DaemonClient }) {
  const connected = useHostRuntimeIsConnected(serverId);
  // COMPAT(sudoApproval): added in v0.11.3, remove gate after 2027-06-10.
  const supported = useHostFeature(serverId, "sudoApproval");

  useEffect(() => {
    const { setHostRequests, clearHost } = useSudoRequestsStore.getState();
    if (!connected || !supported) {
      clearHost(serverId);
      return;
    }
    let cancelled = false;
    const observation = client.observeEvents(["sudo.requests.update"]);
    observation.subscribe({
      snapshot: () => {
        void (async () => {
          try {
            const requests = await client.sudoListRequests();
            if (!cancelled) setHostRequests(serverId, requests);
          } catch (error) {
            if (!cancelled) console.warn(`[Sudo] Failed to list requests for ${serverId}`, error);
          }
        })();
      },
      update: (message) => {
        if (message.type !== "sudo.requests.update") return;
        setHostRequests(serverId, message.payload.requests);
      },
    });
    return () => {
      cancelled = true;
      clearHost(serverId);
      void observation
        .release()
        .catch((error) => console.warn("[Sudo] Failed to release requests", error));
    };
  }, [client, connected, serverId, supported]);

  return null;
}
