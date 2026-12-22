import { describe, expect, it } from "vitest";
import type { HostProfile } from "@/types/host-connection";
import {
  OTA_LAST_HEADER,
  OTA_LAST_KEY,
  OTA_READY_KEY,
  lastResultHeader,
  otaManifestUrl,
  pendingUpdateAfter,
  syncOtaFromDaemon,
  type OtaStateStorage,
  type OtaUpdatesApi,
} from "./ota-sync";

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

/**
 * A stand-in for expo-updates that records override changes. `check` and `fetch` take one
 * behaviour per call (the last one repeats): a result, or an Error to throw.
 */
type CheckStep = { isAvailable: boolean } | Error;
type FetchStep = { isNew: boolean; id?: string } | Error;
function fakeUpdates(
  opts: {
    refuse?: string;
    available?: boolean;
    isNew?: boolean;
    check?: CheckStep[];
    fetch?: FetchStep[];
  } = {},
) {
  const overrides: Array<string | null> = [];
  const checks = opts.check ?? [{ isAvailable: opts.available ?? true }];
  const fetches = opts.fetch ?? [
    opts.refuse ? new Error(opts.refuse) : { isNew: opts.isNew ?? true },
  ];
  let checkCalls = 0;
  let fetchCalls = 0;
  const api: OtaUpdatesApi = {
    isEnabled: true,
    runtimeVersion: "public-22",
    updateId: null,
    setUpdateURLAndRequestHeadersOverride: (o) => {
      overrides.push(o ? o.updateUrl : null);
    },
    checkForUpdateAsync: async () => {
      const step = checks[Math.min(checkCalls++, checks.length - 1)];
      if (step instanceof Error) throw step;
      return step;
    },
    fetchUpdateAsync: async () => {
      const step = fetches[Math.min(fetchCalls++, fetches.length - 1)];
      if (step instanceof Error) throw step;
      return { isNew: step.isNew, manifest: { id: step.id ?? "u-1" } };
    },
  };
  return { api, overrides };
}

/** An in-memory AsyncStorage. */
function memoryStorage(initial: Record<string, string> = {}) {
  const entries = new Map(Object.entries(initial));
  const storage: OtaStateStorage = {
    getItem: async (key) => entries.get(key) ?? null,
    setItem: async (key, value) => {
      entries.set(key, value);
    },
    removeItem: async (key) => {
      entries.delete(key);
    },
  };
  return { storage, entries };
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
      storage: memoryStorage().storage,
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
      storage: memoryStorage().storage,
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
      storage: memoryStorage().storage,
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
      storage: memoryStorage().storage,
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
      storage: memoryStorage().storage,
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
      storage: memoryStorage().storage,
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
      storage: memoryStorage().storage,
    });
    expect(result).toEqual({ status: "no-direct-host" });
  });
});

describe("syncOtaFromDaemon after an earlier download (a READY update exists)", () => {
  const url = "http://192.0.2.10:6767/api/ota/manifest";
  const other = host([{ id: "o", type: "directTcp", endpoint: "192.0.2.20:6767" }]);
  const otherUrl = "http://192.0.2.20:6767/api/ota/manifest";

  async function sync(api: OtaUpdatesApi, storage: OtaStateStorage, hosts = [direct]) {
    return syncOtaFromDaemon({
      hosts,
      updates: api,
      fetch: fetchReturning(200).fn,
      platform: "ios",
      storage,
    });
  }

  it("a check that throws after an earlier successful download keeps the override", async () => {
    const { storage } = memoryStorage();
    const { api, overrides } = fakeUpdates({
      check: [{ isAvailable: true }, new Error("The network connection was lost.")],
    });
    expect((await sync(api, storage)).status).toBe("downloaded");
    const second = await sync(api, storage);
    expect(second).toEqual({
      status: "interrupted",
      manifestUrl: url,
      error: "The network connection was lost.",
      keptManifestUrl: url,
      keptUpdateId: "u-1",
    });
    expect(overrides).toEqual([url, url]);
  });

  it("a download cut short (app suspended) after an earlier successful one keeps the override", async () => {
    const { storage } = memoryStorage();
    const { api, overrides } = fakeUpdates({
      fetch: [{ isNew: true }, new Error("Asset download failed: timed out")],
    });
    await sync(api, storage);
    expect((await sync(api, storage)).status).toBe("interrupted");
    expect(overrides).toEqual([url, url]);
  });

  it("the marker survives a restart of the JS (it is persisted, not in memory)", async () => {
    const { storage, entries } = memoryStorage();
    await sync(fakeUpdates().api, storage);
    expect(JSON.parse(entries.get(OTA_READY_KEY) ?? "null")).toEqual({
      runtimeVersion: "public-22",
      manifestUrl: url,
      updateId: "u-1",
    });
    // A fresh process (new fake, same storage) whose first check fails:
    const { api, overrides } = fakeUpdates({ check: [new Error("Request timed out")] });
    expect((await sync(api, storage)).status).toBe("interrupted");
    expect(overrides).toEqual([url]);
  });

  it("a signature refusal with nothing downloaded before still clears it", async () => {
    const { storage } = memoryStorage();
    const { api, overrides } = fakeUpdates({
      check: [new Error("Manifest download was successful, but signature was incorrect")],
    });
    const result = await sync(api, storage);
    expect(result).toMatchObject({ status: "refused" });
    expect(overrides).toEqual([url, null]);
  });

  it("a READY marker from another native build does not count", async () => {
    const { storage } = memoryStorage({
      [OTA_READY_KEY]: JSON.stringify({
        runtimeVersion: "public-21",
        manifestUrl: url,
        updateId: "x",
      }),
    });
    const { api, overrides } = fakeUpdates({ check: [new Error("offline")] });
    expect((await sync(api, storage)).status).toBe("refused");
    expect(overrides).toEqual([url, null]);
  });

  it("expo-updates refusing (not newer) clears the override and forgets the READY update", async () => {
    const { storage, entries } = memoryStorage();
    const { api, overrides } = fakeUpdates({
      check: [{ isAvailable: true }, { isAvailable: false }, new Error("offline")],
    });
    await sync(api, storage);
    expect((await sync(api, storage)).status).toBe("up-to-date");
    expect(overrides).toEqual([url, url, null]);
    expect(entries.has(OTA_READY_KEY)).toBe(false);
    // so a later failure clears it too
    expect((await sync(api, storage)).status).toBe("refused");
    expect(overrides.at(-1)).toBeNull();
  });

  it("another daemon failing or refusing puts the override back on the daemon whose update is READY", async () => {
    const { storage } = memoryStorage();
    await sync(fakeUpdates().api, storage, [direct]);
    const failing = fakeUpdates({ check: [new Error("offline")] });
    const result = await sync(failing.api, storage, [other]);
    expect(result).toMatchObject({ status: "interrupted", keptManifestUrl: url });
    expect(failing.overrides).toEqual([otherUrl, url]);
    const refusing = fakeUpdates({ available: false });
    expect((await sync(refusing.api, storage, [other])).status).toBe("up-to-date");
    expect(refusing.overrides).toEqual([otherUrl, url]);
  });

  it("storage that fails to read behaves as if nothing was downloaded", async () => {
    const storage: OtaStateStorage = {
      getItem: async () => {
        throw new Error("storage broken");
      },
      setItem: async () => undefined,
      removeItem: async () => undefined,
    };
    const { api, overrides } = fakeUpdates({ check: [new Error("offline")] });
    expect((await sync(api, storage)).status).toBe("refused");
    expect(overrides).toEqual([url, null]);
  });
});

describe("last sync result sent to the daemon", () => {
  it("the probe carries the previous sync's outcome, and nothing on the very first sync", async () => {
    const { storage, entries } = memoryStorage();
    const first = fetchReturning(200);
    await syncOtaFromDaemon({
      hosts: [direct],
      updates: fakeUpdates().api,
      fetch: first.fn,
      platform: "ios",
      storage,
    });
    expect(first.calls[0].headers[OTA_LAST_HEADER]).toBeUndefined();
    expect(entries.get(OTA_LAST_KEY)).toBe("downloaded:u-1");
    const second = fetchReturning(503);
    const result = await syncOtaFromDaemon({
      hosts: [direct],
      updates: fakeUpdates().api,
      fetch: second.fn,
      platform: "ios",
      storage,
    });
    expect(second.calls[0].headers[OTA_LAST_HEADER]).toBe("downloaded:u-1");
    expect(result.status).toBe("unreachable");
    expect(entries.get(OTA_LAST_KEY)).toBe("unreachable:HTTP 503");
  });

  it("formats each outcome as a short printable header value", () => {
    const m = "http://h/api/ota/manifest";
    expect(lastResultHeader({ status: "up-to-date", manifestUrl: m })).toBe("up-to-date");
    expect(
      lastResultHeader({ status: "downloaded", manifestUrl: m, updateId: "ca3ddcdc-1234" }),
    ).toBe("downloaded:ca3ddcdc");
    expect(lastResultHeader({ status: "refused", manifestUrl: m, error: "bad\nsignature ✗" })).toBe(
      "refused:bad signature",
    );
    const long = lastResultHeader({
      status: "unreachable",
      manifestUrl: m,
      error: "x".repeat(500),
    });
    expect(long.length).toBeLessThanOrEqual("unreachable:".length + 120);
    expect(
      lastResultHeader({
        status: "interrupted",
        manifestUrl: m,
        error: "offline",
        keptManifestUrl: m,
        keptUpdateId: "u",
      }),
    ).toBe("interrupted:offline");
  });
});

describe("pendingUpdateAfter (Settings → About)", () => {
  const m = "http://h/api/ota/manifest";
  it("a download is pending until it runs", () => {
    expect(
      pendingUpdateAfter(null, { status: "downloaded", manifestUrl: m, updateId: "u-1" }, null),
    ).toBe("u-1");
    expect(
      pendingUpdateAfter(null, { status: "downloaded", manifestUrl: m, updateId: "u-1" }, "u-1"),
    ).toBeNull();
  });
  it("an unreachable daemon keeps what was pending; a refusal or up-to-date clears it", () => {
    expect(
      pendingUpdateAfter("u-1", { status: "unreachable", manifestUrl: m, error: "x" }, null),
    ).toBe("u-1");
    expect(pendingUpdateAfter("u-1", { status: "up-to-date", manifestUrl: m }, null)).toBeNull();
    expect(
      pendingUpdateAfter("u-1", { status: "refused", manifestUrl: m, error: "x" }, null),
    ).toBeNull();
  });
  it("an interrupted sync shows the READY update it kept", () => {
    expect(
      pendingUpdateAfter(
        null,
        {
          status: "interrupted",
          manifestUrl: m,
          error: "x",
          keptManifestUrl: m,
          keptUpdateId: "u-0",
        },
        null,
      ),
    ).toBe("u-0");
  });
});
