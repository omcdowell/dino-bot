import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { networkInterfaces } from "node:os";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WebSocketServer } from "ws";

/**
 * A session token saved under the empty server id (a host typed in before anyone knew its id) is
 * found again when the next host is typed in. These tests type an address into the real store and
 * client, and record what the server at that address receives.
 */

const disk = vi.hoisted(() => new Map<string, string>());
vi.mock("@react-native-async-storage/async-storage", () => ({
  default: {
    getItem: async (key: string) => disk.get(key) ?? null,
    setItem: async (key: string, value: string) => void disk.set(key, value),
    removeItem: async (key: string) => void disk.delete(key),
  },
}));

const SAVED_TOKEN = "token-of-an-earlier-host";
const PASSWORD = "typed-password";

function machineAddress(): string | undefined {
  return Object.values(networkInterfaces())
    .flatMap((entries) => entries ?? [])
    .find((entry) => entry.family === "IPv4" && !entry.internal)?.address;
}

/** A server that records the upgrade headers and frames it receives, and names itself. */
async function startServer(host: string) {
  const received: string[] = [];
  const server = new WebSocketServer({ host, port: 0 });
  server.on("connection", (socket, request) => {
    received.push(JSON.stringify(request.rawHeaders));
    socket.on("message", (data) => {
      received.push(String(data));
      const payload = { status: "server_info", serverId: "srv_next", hostname: "next" };
      const message = { type: "status", payload: { ...payload, version: null, features: {} } };
      socket.send(JSON.stringify({ type: "session", message }));
    });
  });
  await once(server, "listening");
  return {
    received,
    endpoint: `${host}:${(server.address() as AddressInfo).port}`,
    close: async () => {
      for (const socket of server.clients) socket.terminate();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

// Each test loads the whole host runtime afresh.
describe("a token saved under the empty server id", { timeout: 30_000 }, () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  beforeEach(() => {
    vi.resetModules();
    disk.clear();
    disk.set(
      "@paseo:session-tokens-v1",
      JSON.stringify({ [JSON.stringify(["", "direct"])]: { token: SAVED_TOKEN } }),
    );
  });

  afterEach(async () => {
    while (cleanups.length > 0) await cleanups.pop()!();
  });

  async function typeAddress(endpoint: string): Promise<unknown> {
    const { HostRuntimeStore } = await import("./host-runtime");
    const { getSessionTokenRegistry } = await import("./session-token-store");
    await getSessionTokenRegistry().ready;
    const store = new HostRuntimeStore({ unloadJournal: null });
    cleanups.push(() => store.syncHosts([]));
    return store
      .probeAndUpsertDirectConnection({ endpoint, password: PASSWORD })
      .then(() => null)
      .catch((error: unknown) => error);
  }

  it("never reaches a server on another machine: no socket is opened to it", async () => {
    // This machine's own network address stands in: the app decides on the address, not the route.
    const address = machineAddress();
    if (!address) return;
    const server = await startServer(address);
    cleanups.push(server.close);
    const error = await typeAddress(server.endpoint);
    expect(server.received).toEqual([]);
    expect(String(error)).toMatch(/scan the pairing code/i);
  });

  it("control: a server on this device does receive it", async () => {
    const server = await startServer("127.0.0.1");
    cleanups.push(server.close);
    await typeAddress(server.endpoint);
    expect(server.received.join("\n")).toContain(SAVED_TOKEN);
  });
});
