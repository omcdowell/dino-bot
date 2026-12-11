import AsyncStorage from "@react-native-async-storage/async-storage";
import { Platform } from "react-native";
import { ReconnectTiming, type ReconnectTimingRecord } from "@getpaseo/client";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { isTailnetEndpoint } from "@/hosts/pair-deep-link";
import { useSessionStore } from "@/stores/session-store";
import type { HostConnection } from "@/types/host-connection";
import {
  resolveAppVersion,
  resolveDisplayVersion,
  resolveNativeBuildNumber,
} from "@/utils/app-version";
import { ReconnectTimingStore, type StoredReconnectTiming } from "./store";

/**
 * Reconnect timing on the phone (measurement only; nothing here changes how the app connects).
 * One ReconnectTiming per host, attached to whichever client is active. Finished records go to a
 * bounded store and from there, in batches, to the host's daemon, which appends them to
 * `$PASEO_HOME/diagnostics/reconnect-timing.jsonl` (`scripts/reconnect-stats.mjs` reads it).
 */

const UPLOAD_BATCH = 200;
const UPLOAD_DELAY_MS = 3_000;

let sharedStore: ReconnectTimingStore | null = null;

export function getReconnectTimingStore(): ReconnectTimingStore {
  if (!sharedStore) {
    sharedStore = new ReconnectTimingStore({ storage: AsyncStorage });
    void sharedStore.load();
  }
  return sharedStore;
}

/** What the records name as the transport. Tailscale addresses are told apart from other direct ones. */
export function reconnectTransportLabel(connection: HostConnection): string {
  switch (connection.type) {
    case "relay":
      return "relay";
    case "directTcp":
      return isTailnetEndpoint(connection.endpoint) ? "direct-tailnet" : "direct";
    case "directSocket":
    case "directPipe":
      return "local";
    case "remoteSsh":
      return "ssh";
  }
}

function appMeta(): Record<string, string | null> {
  return {
    version: resolveDisplayVersion(),
    engine: resolveAppVersion(),
    build: resolveNativeBuildNumber(),
    platform: Platform.OS,
  };
}

/**
 * The record's `ui` phase: the chats on screen have caught up (each visible chat's timeline is
 * "ready"). With no chat open, usable as soon as the session is up. Checked off the connect path
 * and again whenever the timeline sync changes, until the recorder stops waiting.
 */
function watchUiUsable(serverId: () => string, timing: ReconnectTiming): () => void {
  let stopped = false;
  let unsubscribeSync: (() => void) | null = null;
  let watchedSync: unknown = null;
  const stop = () => {
    if (stopped) return;
    stopped = true;
    unsubscribeSync?.();
    unsubscribeStore();
  };
  const check = () => {
    if (stopped) return;
    if (!timing.awaitingUi) {
      stop();
      return;
    }
    const sync = useSessionStore.getState().sessions[serverId()]?.viewedTimelineSync ?? null;
    if (sync !== watchedSync) {
      unsubscribeSync?.();
      unsubscribeSync = sync ? sync.subscribe(check) : null;
      watchedSync = sync;
    }
    const ids = sync?.visibleAgentIds() ?? [];
    if (sync && !ids.every((id) => sync.getAgentTimelineStatus(id) === "ready")) return;
    stop();
    timing.uiUsable(ids.length);
  };
  const unsubscribeStore = useSessionStore.subscribe(check);
  void Promise.resolve().then(check);
  return stop;
}

export interface HostReconnectTiming {
  timing: ReconnectTiming;
  /** The client that carries uploads (the active one). */
  setClient(client: DaemonClient | null): void;
  dispose(): void;
}

/** The recorder of one host. `serverId` is read when needed: a host's id can be reconciled. */
export function createHostReconnectTiming(input: {
  serverId: () => string;
  store?: ReconnectTimingStore;
}): HostReconnectTiming {
  const store = input.store ?? getReconnectTimingStore();
  let client: DaemonClient | null = null;
  let stopUi: (() => void) | null = null;
  let uploadTimer: ReturnType<typeof setTimeout> | null = null;
  let uploading = false;

  const upload = async () => {
    uploadTimer = null;
    const current = client;
    if (uploading || !current || !current.isConnected) return;
    if (current.getLastServerInfoMessage()?.features?.reconnectTimings !== true) return;
    await store.load();
    const batch = store.unsent(input.serverId(), UPLOAD_BATCH);
    if (batch.length === 0) return;
    uploading = true;
    try {
      const result = await current.uploadReconnectTimings(batch);
      if (result.error === null) {
        store.markSent(batch.map((record) => record.id));
        if (batch.length === UPLOAD_BATCH) scheduleUpload();
      }
    } catch {
      // Not sent: the records stay unsent and go with the next batch.
    } finally {
      uploading = false;
    }
  };
  const scheduleUpload = () => {
    if (uploadTimer !== null) return;
    uploadTimer = setTimeout(() => void upload(), UPLOAD_DELAY_MS);
  };

  const timing: ReconnectTiming = new ReconnectTiming({
    app: appMeta(),
    emit: (record: ReconnectTimingRecord) => {
      store.add(input.serverId(), record);
      scheduleUpload();
    },
    onAwaitUi: () => {
      stopUi?.();
      stopUi = watchUiUsable(input.serverId, timing);
    },
  });

  return {
    timing,
    setClient(next) {
      client = next;
    },
    dispose() {
      stopUi?.();
      stopUi = null;
      if (uploadTimer !== null) clearTimeout(uploadTimer);
      uploadTimer = null;
      client = null;
    },
  };
}

/** For the network report: a count per outcome and the newest records, one JSON line each. */
export function formatReconnectTimingSection(
  entries: ReadonlyArray<StoredReconnectTiming>,
  newest = 50,
): string {
  const lines = [`Reconnect timing: ${entries.length} records on this phone`];
  const counts = new Map<string, number>();
  for (const entry of entries) {
    const key = `${entry.r.trigger}/${entry.r.outcome}`;
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  if (counts.size > 0) {
    lines.push(
      [...counts.entries()]
        .sort((a, b) => b[1] - a[1])
        .map(([key, count]) => `${key} ${count}`)
        .join(", "),
    );
  }
  const unsent = entries.filter((entry) => !entry.sent).length;
  lines.push(`Not yet on the computer: ${unsent}`);
  for (const entry of entries.slice(-newest)) lines.push(JSON.stringify(entry.r));
  return lines.join("\n");
}
