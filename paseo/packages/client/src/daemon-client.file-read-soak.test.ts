import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import {
  encodeFileTransferFrame,
  FileTransferOpcode,
} from "@getpaseo/protocol/binary-frames/index";
import { DaemonClient } from "./daemon-client.js";
import type { DaemonTransport } from "./daemon-client-transport-types.js";

/**
 * Soak: a file read that times out half-way, then the socket drops and the client reconnects,
 * 200 times. Nothing of a dead read may stay behind: not in the file-read maps, not in the
 * waiters, not on the heap (each round leaves 64 KB of received chunks to leak).
 */

const ROUNDS = 200;
const CHUNK = new Uint8Array(64 * 1024).fill(97);

const noopLogger = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
  child() {
    return this;
  },
} as never;

class FakeSocket {
  private onMessage: (data: unknown, binary: boolean) => void = () => {};
  private onOpen: () => void = () => {};
  private onClose: (event?: unknown) => void = () => {};

  readonly transport: DaemonTransport = {
    send: (data) => {
      if (typeof data !== "string") return;
      const frame = JSON.parse(data) as { type?: string };
      if (frame.type === "ping") this.onMessage(JSON.stringify({ type: "pong" }), false);
    },
    close: () => {},
    onMessage: (handler) => {
      this.onMessage = handler;
      return () => {
        this.onMessage = () => {};
      };
    },
    onOpen: (handler) => {
      this.onOpen = handler;
      return () => {};
    },
    onClose: (handler) => {
      this.onClose = handler;
      return () => {};
    },
    onError: () => () => {},
  };

  connect(): void {
    this.onOpen();
    this.onMessage(
      JSON.stringify({
        type: "session",
        message: {
          type: "status",
          payload: { status: "server_info", serverId: "srv_soak", hostname: null, version: null },
        },
      }),
      false,
    );
  }

  binary(frame: Uint8Array): void {
    this.onMessage(frame, true);
  }

  drop(): void {
    this.onClose({ code: 1006, reason: "" });
  }
}

/** JS heap plus ArrayBuffer backing stores (received chunks live there, outside heapUsed). */
function memoryInUse(): number {
  const usage = process.memoryUsage();
  return usage.heapUsed + usage.arrayBuffers;
}

/**
 * Memory after a full collection. Freed ArrayBuffers give their backing store back only after a
 * turn of the event loop, so collect over a few real (unfaked) setImmediate turns.
 */
async function settledMemory(gc: () => void): Promise<number> {
  for (let turn = 0; turn < 5; turn += 1) {
    gc();
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  gc();
  return memoryInUse();
}

function forceGc(): () => void {
  setFlagsFromString("--expose-gc");
  return runInNewContext("gc") as () => void;
}

const clients: DaemonClient[] = [];

beforeEach(() => {
  vi.useFakeTimers({
    toFake: ["Date", "setTimeout", "clearTimeout", "setInterval", "clearInterval", "performance"],
  });
});

afterEach(async () => {
  for (const client of clients.splice(0)) await client.close().catch(() => undefined);
  vi.useRealTimers();
});

test(`file read timeout then reconnect, ${ROUNDS} times: no growth of pending maps or heap`, async () => {
  const sockets: FakeSocket[] = [];
  const client = new DaemonClient({
    url: "ws://daemon.test/ws",
    clientId: "clsk_soak",
    logger: noopLogger,
    reconnect: { pathProbe: false },
    transportFactory: () => {
      const socket = new FakeSocket();
      sockets.push(socket);
      return socket.transport;
    },
  });
  clients.push(client);
  const internal = client as unknown as {
    pendingBinaryFileReads: Map<string, unknown>;
    activeBinaryFileTransfers: Map<string, unknown>;
    completedBinaryFileReads: Map<string, unknown>;
    waiters: Set<unknown>;
  };
  const sizes = () => [
    internal.pendingBinaryFileReads.size,
    internal.activeBinaryFileTransfers.size,
    internal.completedBinaryFileReads.size,
    internal.waiters.size,
  ];

  const connected = client.connect();
  await vi.advanceTimersByTimeAsync(0);
  sockets.at(-1)!.connect();
  await connected;

  const gc = forceGc();
  let heapAfterWarmup = 0;
  const outcomes = new Map<string, number>();

  for (let round = 0; round < ROUNDS; round += 1) {
    const socket = sockets.at(-1)!;
    const requestId = `soak-${round}`;
    const read = client.readFile("/work/repo", "big.bin", requestId).then(
      () => "resolved",
      (error: Error) => (/timed out|timeout/i.test(error.message) ? "timeout" : error.message),
    );
    socket.binary(
      encodeFileTransferFrame({
        opcode: FileTransferOpcode.FileBegin,
        requestId,
        metadata: {
          mime: "application/octet-stream",
          size: CHUNK.byteLength * 4,
          encoding: "binary",
          modifiedAt: "2026-05-02T00:00:00.000Z",
        },
      }),
    );
    socket.binary(
      encodeFileTransferFrame({ opcode: FileTransferOpcode.FileChunk, requestId, payload: CHUNK }),
    );
    await vi.advanceTimersByTimeAsync(60_500);
    const outcome = await read;
    outcomes.set(outcome, (outcomes.get(outcome) ?? 0) + 1);

    socket.drop();
    expect(client.getConnectionState().status).toBe("disconnected");
    // Let the reconnect timer fire (whatever the schedule) and the new socket connect.
    while (sockets.at(-1) === socket) await vi.advanceTimersByTimeAsync(250);
    sockets.at(-1)!.connect();
    expect(client.getConnectionState().status).toBe("connected");
    expect(sizes()).toEqual([0, 0, 0, 0]);

    if (round === 19) heapAfterWarmup = await settledMemory(gc);
  }

  expect(Object.fromEntries(outcomes)).toEqual({ timeout: ROUNDS });
  const growth = (await settledMemory(gc)) - heapAfterWarmup;
  // 180 leaked rounds would hold 180 x 64 KB = 11.5 MB of chunks.
  expect(growth).toBeLessThan(3 * 1024 * 1024);
}, 60_000);
