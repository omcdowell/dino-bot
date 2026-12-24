import { beforeEach, describe, expect, it, vi } from "vitest";
import type { DaemonClientConfig } from "@getpaseo/client/internal/daemon-client";
import { DaemonAuthenticationError } from "@getpaseo/client/internal/daemon-client";
import type { DaemonConnectionDependencies, DaemonProbeClient } from "./test-daemon-connection";

class FakeDaemonClient implements DaemonProbeClient {
  readonly lastError: string | null;

  constructor(
    private readonly probe: FakeDaemonProbe,
    readonly config: DaemonClientConfig,
  ) {
    this.lastError = probe.nextLastError;
  }

  async connect(): Promise<void> {
    if (this.probe.nextConnectError) {
      throw this.probe.nextConnectError;
    }
  }

  getLastServerInfoMessage() {
    return {
      serverId: "srv_probe_test",
      hostname: "probe-host",
    };
  }

  async close(): Promise<void> {
    this.probe.closedClients.push(this);
  }
}

class FakeDaemonProbe {
  createdClients: FakeDaemonClient[] = [];
  closedClients: FakeDaemonClient[] = [];
  clientIdsRequested = 0;
  nextConnectError: Error | null = null;
  nextLastError: string | null = null;

  readonly deps: DaemonConnectionDependencies<FakeDaemonClient> = {
    getClientId: async () => {
      this.clientIdsRequested += 1;
      return "cid_shared_probe_test";
    },
    resolveAppVersion: () => null,
    createDesktopTransportFactory: () => null,
    buildDesktopTransportUrl: (target) => {
      if (target.transportType === "ssh") {
        return `paseo+desktop://ssh?host=${encodeURIComponent(target.host)}`;
      }
      return `paseo+desktop://${target.transportType}?path=${encodeURIComponent(target.transportPath)}`;
    },
    createClient: (config) => {
      const client = new FakeDaemonClient(this, config);
      this.createdClients.push(client);
      return client;
    },
  };

  failNextConnection(error: Error, lastError: string | null): void {
    this.nextConnectError = error;
    this.nextLastError = lastError;
  }

  createdConfigs(): DaemonClientConfig[] {
    return this.createdClients.map((client) => client.config);
  }
}

describe("test-daemon-connection connectToDaemon", () => {
  let probe: FakeDaemonProbe;

  beforeEach(() => {
    vi.stubGlobal("__DEV__", false);
    probe = new FakeDaemonProbe();
  });

  it("reuses the app clientId for direct connections", async () => {
    const { connectToDaemon } = await import("./test-daemon-connection");
    const first = await connectToDaemon(
      {
        id: "direct:localhost:6767",
        type: "directTcp",
        endpoint: "localhost:6767",
      },
      undefined,
      probe.deps,
    );
    await first.client.close();

    const second = await connectToDaemon(
      {
        id: "direct:localhost:6767",
        type: "directTcp",
        endpoint: "localhost:6767",
      },
      undefined,
      probe.deps,
    );
    await second.client.close();

    const [firstConfig, secondConfig] = probe.createdConfigs();
    expect(firstConfig?.clientId).toBe("cid_shared_probe_test");
    expect(secondConfig?.clientId).toBe("cid_shared_probe_test");
    expect(probe.clientIdsRequested).toBe(2);
  });

  it("keeps direct TCP probes on the renderer WebSocket", async () => {
    const { connectToDaemon } = await import("./test-daemon-connection");
    const deps = {
      ...probe.deps,
      createWebSocketTransportFactory: () => {
        throw new Error("Direct TCP must not use the desktop WebSocket bridge");
      },
    };

    const result = await connectToDaemon(
      {
        id: "direct:localhost:6767",
        type: "directTcp",
        endpoint: "localhost:6767",
      },
      undefined,
      deps,
    );
    await result.client.close();

    expect(probe.createdConfigs()[0]?.transportFactory).toBeUndefined();
  });

  it("encodes the local socket target into the client config", async () => {
    const { connectToDaemon } = await import("./test-daemon-connection");
    const result = await connectToDaemon(
      {
        id: "socket:/tmp/paseo.sock",
        type: "directSocket",
        path: "/tmp/paseo.sock",
      },
      undefined,
      probe.deps,
    );
    await result.client.close();

    expect(probe.createdConfigs()[0]?.url).toBe("paseo+desktop://socket?path=%2Ftmp%2Fpaseo.sock");
  });

  it("uses the desktop transport for Remote SSH connections", async () => {
    const { connectToDaemon } = await import("./test-daemon-connection");
    const transportFactory = vi.fn();
    const result = await connectToDaemon(
      {
        id: "ssh:deploy%40example.com:2222:%2Fkeys%2Fpaseo",
        type: "remoteSsh",
        host: "deploy@example.com",
        sshPort: 2222,
        daemonPort: 7777,
      },
      undefined,
      {
        ...probe.deps,
        createDesktopTransportFactory: () => transportFactory,
      },
    );
    await result.client.close();

    expect(probe.createdConfigs()[0]).toMatchObject({
      url: "paseo+desktop://ssh?host=deploy%40example.com",
      transportFactory,
    });
  });

  it("passes the host password into the client config", async () => {
    const { connectToDaemon } = await import("./test-daemon-connection");
    const result = await connectToDaemon(
      {
        id: "direct:localhost:6767",
        type: "directTcp",
        endpoint: "localhost:6767",
      },
      { password: "shared-secret" },
      probe.deps,
    );
    await result.client.close();

    expect(probe.createdConfigs()[0]?.password).toBe("shared-secret");
  });

  it("public build: refuses a non-Tailscale address before opening a socket or sending the password", async () => {
    const { connectToDaemon } = await import("./test-daemon-connection");
    const policy = { tailnetOnly: true };
    for (const endpoint of [
      "192.168.1.23:6767",
      "10.0.0.5:6767",
      "macbook.local:6767",
      "lan:6767",
      "203.0.113.9:6767",
      "evil.example.com:6767",
      "100.128.0.1:6767",
    ]) {
      await expect(
        connectToDaemon(
          { id: `direct:${endpoint}`, type: "directTcp", endpoint, useTls: true },
          { password: "shared-secret", policy },
          probe.deps,
        ),
      ).rejects.toThrow(/only through Tailscale/);
    }
    expect(probe.createdClients).toHaveLength(0);
    expect(probe.clientIdsRequested).toBe(0);

    for (const endpoint of [
      "box.tail1234.ts.net:6767",
      "100.64.0.11:6767",
      "127.0.0.1:6767",
      "localhost:6767",
      "[::1]:6767",
    ]) {
      const result = await connectToDaemon(
        {
          id: `direct:${endpoint}`,
          type: "directTcp",
          endpoint,
          daemonPublicKeyB64: "ZGFlbW9uLXB1YmxpYy1rZXktZm9yLXRlc3RzLTAxMjM0NTY=",
        },
        { password: "shared-secret", policy },
        probe.deps,
      );
      await result.client.close();
    }
    expect(probe.createdConfigs().map((config) => config.password)).toEqual(
      Array(5).fill("shared-secret"),
    );
  });

  it("passes performance tracing into the connected client", async () => {
    const { connectToDaemon } = await import("./test-daemon-connection");
    const trace = {
      isEnabled: () => true,
      beginSection: vi.fn(),
      endSection: vi.fn(),
    };
    const result = await connectToDaemon(
      {
        id: "direct:localhost:6767",
        type: "directTcp",
        endpoint: "localhost:6767",
      },
      { trace },
      probe.deps,
    );
    await result.client.close();

    expect(probe.createdConfigs()[0]?.trace).toBe(trace);
  });

  it("gives the probe client the hello's sync cursors, as it becomes the host's client (R10)", async () => {
    const { connectToDaemon } = await import("./test-daemon-connection");
    const resumeCursors = () => ({ heads: { e: "epoch", s: 4 } });
    const result = await connectToDaemon(
      {
        id: "direct:localhost:6767",
        type: "directTcp",
        endpoint: "localhost:6767",
      },
      { resumeCursors },
      probe.deps,
    );
    await result.client.close();

    expect(probe.createdConfigs()[0]?.resumeCursors).toBe(resumeCursors);
  });

  it("uses relay TLS from the stored connection", async () => {
    const { connectToDaemon } = await import("./test-daemon-connection");
    const tlsResult = await connectToDaemon(
      {
        id: "relay:wss:[::1]:443",
        type: "relay",
        relayEndpoint: "[::1]:443",
        useTls: true,
        daemonPublicKeyB64: "pubkey",
      },
      { serverId: "srv_probe_test" },
      probe.deps,
    );
    await tlsResult.client.close();

    const plainResult = await connectToDaemon(
      {
        id: "relay:relay.paseo.sh:443",
        type: "relay",
        relayEndpoint: "relay.paseo.sh:443",
        useTls: false,
        daemonPublicKeyB64: "pubkey",
      },
      { serverId: "srv_probe_test" },
      probe.deps,
    );
    await plainResult.client.close();

    expect(probe.createdConfigs()[0]?.url).toMatch(/^wss:\/\/\[::1\]\/ws\?/);
    expect(probe.createdConfigs()[1]?.url).toMatch(/^ws:\/\/relay\.paseo\.sh:443\/ws\?/);
  });

  it("surfaces auth rejection as an incorrect password", async () => {
    const { connectToDaemon } = await import("./test-daemon-connection");
    probe.failNextConnection(
      new DaemonAuthenticationError("incorrect_password"),
      "Transport closed (code 4001)",
    );

    await expect(
      connectToDaemon(
        {
          id: "direct:localhost:6767",
          type: "directTcp",
          endpoint: "localhost:6767",
        },
        { password: "wrong-secret" },
        probe.deps,
      ),
    ).rejects.toMatchObject({
      message: "Incorrect password",
      authFailureReason: "incorrect_password",
    });
  });

  it("passes the pairing code's ticket and reports a refused code as a new-code error (QR2)", async () => {
    const { connectToDaemon, getConnectionAuthFailureReason, PAIRING_CODE_USED_MESSAGE } =
      await import("./test-daemon-connection");
    probe.failNextConnection(
      new DaemonAuthenticationError("pairing_ticket_invalid"),
      "Transport closed (code 4001)",
    );
    const connection = {
      id: "direct:localhost:6767",
      type: "directTcp",
      endpoint: "localhost:6767",
    } as const;
    const error = await connectToDaemon(
      connection,
      { pairingTicket: "ppt1.a.b.c" },
      probe.deps,
    ).catch((e: unknown) => e);
    expect(probe.createdClients.at(-1)?.config.pairingTicket).toBe("ppt1.a.b.c");
    expect(error).toMatchObject({
      message: PAIRING_CODE_USED_MESSAGE,
      authFailureReason: "pairing_ticket_invalid",
    });
    expect(PAIRING_CODE_USED_MESSAGE).toMatch(/expired or was already used.*pair`/);
    // Not a password failure: the app must not ask for a password.
    expect(getConnectionAuthFailureReason(error)).toBeNull();
  });

  it("keeps generic transport failures generic when a password was supplied", async () => {
    const { connectToDaemon } = await import("./test-daemon-connection");
    probe.failNextConnection(new Error("Transport error"), "Transport error");

    await expect(
      connectToDaemon(
        {
          id: "direct:localhost:6767",
          type: "directTcp",
          endpoint: "localhost:6767",
        },
        { password: "shared-secret" },
        probe.deps,
      ),
    ).rejects.toMatchObject({
      message: "Transport error",
    });
  });

  it("creates no client for another machine's address without a daemon key", async () => {
    const { connectToDaemon } = await import("./test-daemon-connection");
    for (const useTls of [false, true]) {
      await expect(
        connectToDaemon(
          { id: "direct:lan:6767", type: "directTcp", endpoint: "lan:6767", useTls },
          { password: "shared-secret" },
          probe.deps,
        ),
      ).rejects.toThrow(/scan the pairing code/i);
    }
    expect(probe.createdClients).toEqual([]);
  });
});
