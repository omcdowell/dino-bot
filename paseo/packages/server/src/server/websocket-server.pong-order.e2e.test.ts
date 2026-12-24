import { pbkdf2 } from "node:crypto";
import { promisify } from "node:util";
import { afterEach, beforeEach, expect, test } from "vitest";
import { WebSocket } from "ws";
import { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { createTestPaseoDaemon, type TestPaseoDaemon } from "./test-utils/index.js";

/**
 * A client whose heartbeat goes unanswered opens a fresh connection: if that opens while the old
 * one is still silent, the old one counts as dead. So a daemon that was busy has to answer the
 * heartbeat before it answers a connection made after it, whatever its thread pool (which
 * compresses the frames) is still doing.
 */
let daemon: TestPaseoDaemon;
let client: DaemonClient;
let socket: WebSocket;

beforeEach(async () => {
  daemon = await createTestPaseoDaemon();
  client = new DaemonClient({
    url: `ws://127.0.0.1:${daemon.port}/ws`,
    clientId: "clsk_pong_order",
    clientType: "cli",
    reconnect: { enabled: false },
    webSocketFactory: ((url: string) => {
      socket = new WebSocket(url, { perMessageDeflate: false });
      return socket;
    }) as never,
  });
  await client.connect();
});

afterEach(async () => {
  await client.close();
  await daemon.close();
});

test("a heartbeat is answered before a connection made after it, with the thread pool busy", async () => {
  const order: string[] = [];
  const ponged = new Promise<void>((resolve) => {
    socket.on("message", (data, isBinary) => {
      if (isBinary || data.toString() !== '{"type":"pong"}') return;
      order.push("pong");
      resolve();
    });
  });
  // Every thread of the pool taken, with as much again waiting.
  const threads = Number(process.env.UV_THREADPOOL_SIZE ?? 4);
  const busy = Promise.all(
    Array.from({ length: threads * 2 }, () =>
      promisify(pbkdf2)("x", "y", 400_000, 64, "sha512").then(() => order.push("pool")),
    ),
  );

  socket.send(JSON.stringify({ type: "ping" }));
  const fresh = new WebSocket(`ws://127.0.0.1:${daemon.port}/ws`);
  await new Promise<void>((resolve, reject) => {
    fresh.once("open", () => {
      order.push("fresh connection");
      resolve();
    });
    fresh.once("error", reject);
  });
  fresh.terminate();

  expect(order).toEqual(["pong", "fresh connection"]);
  await Promise.all([ponged, busy]);
});
