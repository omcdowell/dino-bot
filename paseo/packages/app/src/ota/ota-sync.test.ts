import { describe, expect, it } from "vitest";
import type { HostProfile } from "@/types/host-connection";
import { otaManifestUrl, syncOtaFromDaemon, type OtaUpdatesApi } from "./ota-sync";

function host(connections: HostProfile["connections"]): HostProfile {
  return {
    serverId: "srv",
    label: "host",
    appearance: {} as HostProfile["appearance"],
    lifecycle: {},
    connections,
    preferredConnectionId: null,
    createdAt: "",
    updatedAt: "",
  };
}

const direct = host([{ id: "d", type: "directTcp", endpoint: "192.0.2.10:6767" }]);
const relayOnly = host([
  { id: "r", type: "relay", relayEndpoint: "relay.example:443", daemonPublicKeyB64: "k" },
]);

/** A stand-in for expo-updates that records override changes and can refuse a download. */
function fakeUpdates(opts: { refuse?: string; available?: boolean; isNew?: boolean } = {}) {
  const overrides: Array<string | null> = [];
  const api: OtaUpdatesApi = {
    isEnabled: true,
    runtimeVersion: "public-22",
    updateId: null,
    setUpdateURLAndRequestHeadersOverride: (o) => {
      overrides.push(o ? o.updateUrl : null);
    },
    checkForUpdateAsync: async () => ({ isAvailable: opts.available ?? true }),
    fetchUpdateAsync: async () => {
      if (opts.refuse) throw new Error(opts.refuse);
      return { isNew: opts.isNew ?? true, manifest: { id: "u-1" } };
    },
  };
  return { api, overrides };
}

function fetchReturning(status: number) {
  const calls: Array<{ url: string; headers: Record<string, string> }> = [];
  const fn = async (url: string, init: { headers: Record<string, string> }) => {
    calls.push({ url, headers: init.headers });
    return { status };
  };
  return { fn, calls };
}

describe("otaManifestUrl", () => {
  it("uses the first direct host, http for a plain socket", () => {
    expect(otaManifestUrl([relayOnly, direct])).toBe("http://192.0.2.10:6767/api/ota/manifest");
  });
  it("https when the direct connection uses TLS", () => {
    const tls = host([{ id: "t", type: "directTcp", endpoint: "host.example:443", useTls: true }]);
    expect(otaManifestUrl([tls])).toMatch(/^https:\/\/host\.example(:443)?\/api\/ota\/manifest$/);
  });
  it("relay-only hosts have no OTA path", () => {
    expect(otaManifestUrl([relayOnly])).toBeNull();
  });
});

describe("syncOtaFromDaemon", () => {
  it("does nothing when the build has OTA off", async () => {
    const { api, overrides } = fakeUpdates();
    const f = fetchReturning(200);
    const result = await syncOtaFromDaemon({
      hosts: [direct],
      updates: { ...api, isEnabled: false },
      fetch: f.fn,
      platform: "ios",
    });
    expect(result).toEqual({ status: "disabled" });
    expect(f.calls).toHaveLength(0);
    expect(overrides).toEqual([]);
  });

  it("204 from the daemon: up to date, and the override is never touched", async () => {
    const { api, overrides } = fakeUpdates();
    const f = fetchReturning(204);
    const result = await syncOtaFromDaemon({
      hosts: [direct],
      updates: { ...api, updateId: "u-0" },
      fetch: f.fn,
      platform: "ios",
    });
    expect(result.status).toBe("up-to-date");
    expect(f.calls[0].headers).toMatchObject({
      "expo-platform": "ios",
      "expo-runtime-version": "public-22",
      "expo-protocol-version": "1",
      "expo-current-update-id": "u-0",
    });
    expect(overrides).toEqual([]);
  });

  it("an update: points expo-updates at this daemon and keeps the override once downloaded", async () => {
    const { api, overrides } = fakeUpdates();
    const result = await syncOtaFromDaemon({
      hosts: [direct],
      updates: api,
      fetch: fetchReturning(200).fn,
      platform: "ios",
    });
    expect(result).toEqual({
      status: "downloaded",
      manifestUrl: "http://192.0.2.10:6767/api/ota/manifest",
      updateId: "u-1",
    });
    expect(overrides).toEqual(["http://192.0.2.10:6767/api/ota/manifest"]);
  });

  it("a refused update (bad signature) clears the override so the embedded bundle stays launchable", async () => {
    const { api, overrides } = fakeUpdates({ refuse: "Manifest signature is invalid" });
    const result = await syncOtaFromDaemon({
      hosts: [direct],
      updates: api,
      fetch: fetchReturning(200).fn,
      platform: "ios",
    });
    expect(result).toMatchObject({ status: "refused", error: "Manifest signature is invalid" });
    expect(overrides).toEqual(["http://192.0.2.10:6767/api/ota/manifest", null]);
  });

  it("nothing new after all: the override is cleared again", async () => {
    const { api, overrides } = fakeUpdates({ isNew: false });
    const result = await syncOtaFromDaemon({
      hosts: [direct],
      updates: api,
      fetch: fetchReturning(200).fn,
      platform: "ios",
    });
    expect(result.status).toBe("up-to-date");
    expect(overrides).toEqual(["http://192.0.2.10:6767/api/ota/manifest", null]);
  });

  it("an unreachable daemon changes nothing", async () => {
    const { api, overrides } = fakeUpdates();
    const result = await syncOtaFromDaemon({
      hosts: [direct],
      updates: api,
      fetch: async () => {
        throw new Error("Network request failed");
      },
      platform: "ios",
    });
    expect(result).toMatchObject({ status: "unreachable", error: "Network request failed" });
    expect(overrides).toEqual([]);
  });

  it("relay-only phone: no direct host", async () => {
    const { api } = fakeUpdates();
    const result = await syncOtaFromDaemon({
      hosts: [relayOnly],
      updates: api,
      fetch: fetchReturning(200).fn,
      platform: "ios",
    });
    expect(result).toEqual({ status: "no-direct-host" });
  });
});
