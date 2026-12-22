/**
 * Over-the-air JS updates from the user's own daemon (R18). The daemon serves signed Expo Updates
 * (packages/server/src/server/ota/ota-routes.ts); expo-updates checks the signature against the
 * certificate built into this binary and each file against the signed hash, and only then keeps
 * the update. It runs at the next cold start.
 *
 * Why the URL override is set only once the daemon HAS an update: with an override in place,
 * expo-updates stops treating the embedded bundle as launchable (disableAntiBrickingMeasures),
 * so an override with nothing downloaded would make the next start an emergency launch. A refused
 * update therefore clears the override again, unless an update from this daemon is already READY.
 *
 * Why a persisted marker (OTA_READY_KEY): expo-updates launches the newest READY update stored
 * under the override's origin (UpdatesDatabase.launchableUpdates, scoped by
 * UpdatesConfig.normalizedURLOrigin), and only the reaper deletes one, and only updates older than
 * the one it just launched. So once fetchUpdateAsync has succeeded for a manifest URL, the override
 * for that URL stays safe whatever a later check does. expo-updates gives JS no way to ask whether
 * such an update exists, and every failure (bad signature, hash mismatch, dropped connection,
 * suspended app) rejects with the same code (ERR_UPDATES_CHECK / ERR_UPDATES_FETCH) and only a
 * message, so the app remembers each successful download itself and decides from that, never from
 * the error text.
 */
import type { HostProfile } from "@/types/host-connection";
import { buildDaemonWebSocketUrl } from "@/utils/daemon-endpoints";

/** The slice of expo-updates this module uses (the real module, or a test fake). */
export interface OtaUpdatesApi {
  isEnabled: boolean;
  runtimeVersion: string | null;
  updateId: string | null;
  setUpdateURLAndRequestHeadersOverride(
    configOverride: { updateUrl: string; requestHeaders: Record<string, string> } | null,
  ): void;
  checkForUpdateAsync(): Promise<{ isAvailable: boolean }>;
  fetchUpdateAsync(): Promise<{ isNew: boolean; manifest?: { id?: string } | undefined }>;
}

export type FetchLike = (
  url: string,
  init: { method: "GET"; headers: Record<string, string> },
) => Promise<{ status: number }>;

/** The AsyncStorage calls this module uses (the real AsyncStorage, or a test fake). */
export interface OtaStateStorage {
  getItem(key: string): Promise<string | null>;
  setItem(key: string, value: string): Promise<void>;
  removeItem(key: string): Promise<void>;
}

/** The last update fetchUpdateAsync stored as READY, per native runtime (see the header comment). */
export const OTA_READY_KEY = "paseo.ota.ready";
/** The last sync's outcome, sent to the daemon with the next probe (OTA_LAST_HEADER). */
export const OTA_LAST_KEY = "paseo.ota.last";
/** Probe header carrying the previous sync's outcome, so the daemon log shows what the phone saw. */
export const OTA_LAST_HEADER = "x-paseo-ota-last";

interface ReadyMarker {
  runtimeVersion: string;
  manifestUrl: string;
  updateId: string | null;
}

export type OtaSyncResult =
  | { status: "disabled" }
  | { status: "no-direct-host" }
  | { status: "unreachable"; manifestUrl: string; error: string }
  | { status: "up-to-date"; manifestUrl: string }
  | { status: "downloaded"; manifestUrl: string; updateId: string | null }
  /** Check or download failed and nothing READY is known: the override was cleared. */
  | { status: "refused"; manifestUrl: string; error: string }
  /**
   * Check or download failed, but an earlier download from `keptManifestUrl` is READY: the
   * override points there, so the next cold start runs that update.
   */
  | {
      status: "interrupted";
      manifestUrl: string;
      error: string;
      keptManifestUrl: string;
      keptUpdateId: string | null;
    };

/**
 * The manifest URL on the first host the phone reaches directly (tailnet or LAN). Relay-only hosts
 * have no HTTP path to the daemon, so they get no OTA.
 */
export function otaManifestUrl(hosts: readonly HostProfile[]): string | null {
  for (const host of hosts) {
    for (const connection of host.connections) {
      if (connection.type !== "directTcp") continue;
      let parsed: URL;
      try {
        parsed = new URL(
          buildDaemonWebSocketUrl(connection.endpoint, { useTls: connection.useTls ?? false }),
        );
      } catch {
        continue;
      }
      const scheme = parsed.protocol === "wss:" ? "https:" : "http:";
      return `${scheme}//${parsed.host}/api/ota/manifest`;
    }
  }
  return null;
}

export async function syncOtaFromDaemon(input: {
  hosts: readonly HostProfile[];
  updates: OtaUpdatesApi;
  fetch: FetchLike;
  platform: "ios" | "android";
  storage: OtaStateStorage;
}): Promise<OtaSyncResult> {
  const { updates } = input;
  if (!updates.isEnabled || !updates.runtimeVersion) return { status: "disabled" };
  const manifestUrl = otaManifestUrl(input.hosts);
  if (!manifestUrl) return { status: "no-direct-host" };
  const result = await syncWithDaemon(
    { ...input, runtimeVersion: updates.runtimeVersion },
    manifestUrl,
  );
  await writeQuietly(() => input.storage.setItem(OTA_LAST_KEY, lastResultHeader(result)));
  return result;
}

async function syncWithDaemon(
  input: {
    updates: OtaUpdatesApi;
    fetch: FetchLike;
    platform: "ios" | "android";
    storage: OtaStateStorage;
    runtimeVersion: string;
  },
  manifestUrl: string,
): Promise<OtaSyncResult> {
  const { updates, storage, runtimeVersion } = input;
  const last = await readQuietly(() => storage.getItem(OTA_LAST_KEY));

  // A cheap probe first: 204 means this daemon has nothing newer for this exact native build.
  let probeStatus: number;
  try {
    const response = await input.fetch(manifestUrl, {
      method: "GET",
      headers: {
        "expo-platform": input.platform,
        "expo-runtime-version": runtimeVersion,
        "expo-protocol-version": "1",
        ...(updates.updateId ? { "expo-current-update-id": updates.updateId } : {}),
        ...(last ? { [OTA_LAST_HEADER]: last } : {}),
      },
    });
    probeStatus = response.status;
  } catch (error) {
    return { status: "unreachable", manifestUrl, error: errorText(error) };
  }
  if (probeStatus === 204) return { status: "up-to-date", manifestUrl };
  if (probeStatus !== 200) {
    return { status: "unreachable", manifestUrl, error: `HTTP ${probeStatus}` };
  }

  const ready = await readReadyMarker(storage, runtimeVersion);
  try {
    updates.setUpdateURLAndRequestHeadersOverride({ updateUrl: manifestUrl, requestHeaders: {} });
    const check = await updates.checkForUpdateAsync();
    if (!check.isAvailable) {
      // expo-updates itself said no (nothing newer than what runs, wrong runtime, failed before).
      await fallBackAfterRefusal(updates, storage, ready, manifestUrl);
      return { status: "up-to-date", manifestUrl };
    }
    const fetched = await updates.fetchUpdateAsync();
    if (!fetched.isNew) {
      await fallBackAfterRefusal(updates, storage, ready, manifestUrl);
      return { status: "up-to-date", manifestUrl };
    }
    const updateId = fetched.manifest?.id ?? null;
    // READY in expo's database now (AppLoader marks it finished before fetchUpdateAsync resolves).
    const marker: ReadyMarker = { runtimeVersion, manifestUrl, updateId };
    await writeQuietly(() => storage.setItem(OTA_READY_KEY, JSON.stringify(marker)));
    return { status: "downloaded", manifestUrl, updateId };
  } catch (error) {
    // Bad signature, wrong hash, a broken download, a dropped connection or a suspended app: JS
    // cannot tell them apart (see the header comment), and it does not need to. If an earlier
    // download is READY, the override for its URL launches that verified update; otherwise the
    // override must go so the embedded bundle stays launchable.
    if (ready) {
      if (ready.manifestUrl !== manifestUrl) {
        trySetOverride(updates, ready.manifestUrl);
      }
      return {
        status: "interrupted",
        manifestUrl,
        error: errorText(error),
        keptManifestUrl: ready.manifestUrl,
        keptUpdateId: ready.updateId,
      };
    }
    trySetOverride(updates, null);
    return { status: "refused", manifestUrl, error: errorText(error) };
  }
}

/**
 * expo-updates refused what `manifestUrl` serves. If that daemon is where the READY update came
 * from, its override goes (the update it serves is no longer wanted). If the READY update came from
 * another daemon, the override goes back to that one, as it was before this sync.
 */
async function fallBackAfterRefusal(
  updates: OtaUpdatesApi,
  storage: OtaStateStorage,
  ready: ReadyMarker | null,
  manifestUrl: string,
): Promise<void> {
  if (ready && ready.manifestUrl !== manifestUrl) {
    updates.setUpdateURLAndRequestHeadersOverride({
      updateUrl: ready.manifestUrl,
      requestHeaders: {},
    });
    return;
  }
  updates.setUpdateURLAndRequestHeadersOverride(null);
  if (ready) await writeQuietly(() => storage.removeItem(OTA_READY_KEY));
}

function trySetOverride(updates: OtaUpdatesApi, url: string | null): void {
  try {
    updates.setUpdateURLAndRequestHeadersOverride(
      url ? { updateUrl: url, requestHeaders: {} } : null,
    );
  } catch {
    // nothing more to undo
  }
}

async function readReadyMarker(
  storage: OtaStateStorage,
  runtimeVersion: string,
): Promise<ReadyMarker | null> {
  const raw = await readQuietly(() => storage.getItem(OTA_READY_KEY));
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<ReadyMarker>;
    // A marker from another native build names an update this binary never stored.
    if (parsed.runtimeVersion !== runtimeVersion || typeof parsed.manifestUrl !== "string") {
      return null;
    }
    return {
      runtimeVersion,
      manifestUrl: parsed.manifestUrl,
      updateId: typeof parsed.updateId === "string" ? parsed.updateId : null,
    };
  } catch {
    return null;
  }
}

/**
 * The OTA_LAST_HEADER value for a result: `downloaded:<id8>`, `up-to-date`,
 * `interrupted:<msg>` (kept a READY update), `refused:<msg>` or `unreachable:<msg>`.
 * Printable ASCII only and short, so it is always a valid header value.
 */
export function lastResultHeader(result: OtaSyncResult): string {
  switch (result.status) {
    case "downloaded":
      return result.updateId ? `downloaded:${result.updateId.slice(0, 8)}` : "downloaded";
    case "interrupted":
    case "refused":
    case "unreachable":
      return `${result.status}:${headerSafe(result.error)}`;
    default:
      return result.status;
  }
}

function headerSafe(text: string): string {
  return text
    .replace(/[^\x20-\x7e]+/g, " ")
    .trim()
    .slice(0, 120);
}

/**
 * The update that will run at the next cold start, for Settings → About: the one just downloaded,
 * or the READY one an interrupted sync kept. An unreachable daemon changes nothing; any other
 * result means nothing new is waiting.
 */
export function pendingUpdateAfter(
  previous: string | null,
  result: OtaSyncResult,
  runningUpdateId: string | null,
): string | null {
  let pending: string | null;
  switch (result.status) {
    case "downloaded":
      pending = result.updateId;
      break;
    case "interrupted":
      pending = result.keptUpdateId;
      break;
    case "unreachable":
    case "no-direct-host":
    case "disabled":
      pending = previous;
      break;
    default:
      pending = null;
  }
  return pending && pending !== runningUpdateId ? pending : null;
}

async function readQuietly(read: () => Promise<string | null>): Promise<string | null> {
  try {
    return await read();
  } catch {
    return null;
  }
}

async function writeQuietly(write: () => Promise<void>): Promise<void> {
  try {
    await write();
  } catch {
    // Storage failing only loses the marker: a later failure then clears the override as before.
  }
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
