/**
 * Over-the-air JS updates from the user's own daemon (R18). The daemon serves signed Expo Updates
 * (packages/server/src/server/ota/ota-routes.ts); expo-updates checks the signature against the
 * certificate built into this binary and each file against the signed hash, and only then keeps
 * the update. It runs at the next cold start.
 *
 * Why the URL override is set only once the daemon HAS an update: with an override in place,
 * expo-updates stops treating the embedded bundle as launchable (disableAntiBrickingMeasures),
 * so an override with nothing downloaded would make the next start an emergency launch. Any
 * failed or refused download therefore clears the override again.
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

export type OtaSyncResult =
  | { status: "disabled" }
  | { status: "no-direct-host" }
  | { status: "unreachable"; manifestUrl: string; error: string }
  | { status: "up-to-date"; manifestUrl: string }
  | { status: "downloaded"; manifestUrl: string; updateId: string | null }
  | { status: "refused"; manifestUrl: string; error: string };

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
}): Promise<OtaSyncResult> {
  const { updates } = input;
  if (!updates.isEnabled || !updates.runtimeVersion) return { status: "disabled" };
  const manifestUrl = otaManifestUrl(input.hosts);
  if (!manifestUrl) return { status: "no-direct-host" };

  // A cheap probe first: 204 means this daemon has nothing newer for this exact native build.
  let probeStatus: number;
  try {
    const response = await input.fetch(manifestUrl, {
      method: "GET",
      headers: {
        "expo-platform": input.platform,
        "expo-runtime-version": updates.runtimeVersion,
        "expo-protocol-version": "1",
        ...(updates.updateId ? { "expo-current-update-id": updates.updateId } : {}),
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

  try {
    updates.setUpdateURLAndRequestHeadersOverride({ updateUrl: manifestUrl, requestHeaders: {} });
    const check = await updates.checkForUpdateAsync();
    if (!check.isAvailable) {
      updates.setUpdateURLAndRequestHeadersOverride(null);
      return { status: "up-to-date", manifestUrl };
    }
    const fetched = await updates.fetchUpdateAsync();
    if (!fetched.isNew) {
      updates.setUpdateURLAndRequestHeadersOverride(null);
      return { status: "up-to-date", manifestUrl };
    }
    return { status: "downloaded", manifestUrl, updateId: fetched.manifest?.id ?? null };
  } catch (error) {
    // Bad signature, wrong hash, or a broken download: keep running what we have.
    try {
      updates.setUpdateURLAndRequestHeadersOverride(null);
    } catch {
      // nothing more to undo
    }
    return { status: "refused", manifestUrl, error: errorText(error) };
  }
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
