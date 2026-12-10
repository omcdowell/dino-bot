import { readFile } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import { afterEach, beforeEach, expect, test } from "vitest";
import { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { createDaemonTestContext, type DaemonTestContext } from "../test-utils/index.js";
import { ThrottledProxy } from "../test-utils/throttled-proxy.js";

/**
 * R11 (L14, G6): photo uploads in an acknowledged window over the lab's bad3g link
 * (test-utils/throttled-proxy: 300 ms RTT, 5% loss as retransmit stalls, 750 kbit/s).
 *
 * - a ping sent during an upload waits behind at most one window of photo bytes, not the photo;
 * - after a hard drop mid-upload, the retry with the same resumeKey continues from the daemon's
 *   offset and the stored file is intact;
 * - the client's `uploadAcks: false` (and the daemon's PASEO_UPLOAD_ACKS=0) keep the old path.
 */

const BAD3G = { rttMs: 300, loss: 0.05, bitsPerSecond: 750_000 };
const PHOTO_BYTES = 400 * 1024;

let ctx: DaemonTestContext;
let proxy: ThrottledProxy;
let proxyPort = 0;
const clients: DaemonClient[] = [];

beforeEach(async () => {
  ctx = await createDaemonTestContext();
  proxy = new ThrottledProxy({ host: "127.0.0.1", port: ctx.daemon.port }, BAD3G, { seed: 11 });
  proxyPort = await proxy.listen();
});

afterEach(async () => {
  await Promise.all(clients.splice(0).map((client) => client.close()));
  await proxy.close();
  await ctx.cleanup();
}, 60_000);

function makeClient(options: { uploadAcks?: boolean } = {}): DaemonClient {
  const client = new DaemonClient({
    url: `ws://127.0.0.1:${proxyPort}/ws`,
    clientId: `r11-${Math.random()}`,
    reconnect: { enabled: true },
    ...(options.uploadAcks === undefined ? {} : { uploadAcks: options.uploadAcks }),
  });
  clients.push(client);
  return client;
}

/** Resolves on the first call of the returned callback (a definite marker, not a sleep). */
function marker(): { hit: () => void; reached: Promise<void> } {
  let hit = () => {};
  const reached = new Promise<void>((resolve) => (hit = resolve));
  return { hit, reached };
}

/** Back-to-back ping round trips from `started` until `work` settles. */
async function pingsDuring(
  client: DaemonClient,
  started: Promise<void>,
  work: Promise<unknown>,
): Promise<number[]> {
  const rtts: number[] = [];
  const state = { running: true };
  void work.finally(() => (state.running = false)).catch(() => {});
  await started;
  while (state.running) {
    const sentAt = performance.now();
    await client.ping({ timeoutMs: 60_000 });
    if (state.running) rtts.push(performance.now() - sentAt);
  }
  return rtts;
}

const max = (values: number[]) => Math.max(...values);

test("a ping during a windowed upload waits behind one window, not the photo", async () => {
  const client = makeClient();
  await client.connect();
  const bytes = randomBytes(PHOTO_BYTES);
  const progress: number[] = [];
  // Measure once the window is past its first RTTs and the link is full.
  const filling = marker();
  const upload = client.uploadFile({
    fileName: "photo.jpg",
    mimeType: "image/jpeg",
    bytes,
    resumeKey: "msg-1:photo-1",
    onProgress: (sent) => {
      progress.push(sent);
      if (sent >= 64 * 1024) filling.hit();
    },
  });
  const rtts = await pingsDuring(client, filling.reached, upload);
  const result = await upload;
  expect(result.error).toBeNull();
  await expect(readFile(result.file!.path)).resolves.toEqual(bytes);
  // Progress is the daemon's acks: 16 KB steps, ending at the size.
  expect(progress.at(-1)).toBe(PHOTO_BYTES);
  expect(progress.length).toBeGreaterThanOrEqual(PHOTO_BYTES / (16 * 1024));
  expect(rtts.length).toBeGreaterThan(3);
  // 400 KB at 750 kbit/s is 4.4 s of link time; a window is a few hundred ms.
  expect(max(rtts)).toBeLessThan(1_500);
  console.info(`[r11] windowed: ${rtts.length} pings, max ${Math.round(max(rtts))} ms`);
}, 90_000);

test("rollback (uploadAcks false): the old path holds a ping behind the photo", async () => {
  const client = makeClient({ uploadAcks: false });
  await client.connect();
  const bytes = randomBytes(PHOTO_BYTES);
  // The old path hands every chunk to the socket at once (progress counts bytes handed over):
  // a ping sent right behind them waits for all of them.
  const handed = marker();
  const upload = client.uploadFile({
    fileName: "photo.jpg",
    mimeType: "image/jpeg",
    bytes,
    onProgress: (sent, total) => {
      if (sent === total) handed.hit();
    },
  });
  await handed.reached;
  const started = performance.now();
  await client.ping({ timeoutMs: 60_000 });
  const held = performance.now() - started;
  const result = await upload;
  expect(result.error).toBeNull();
  expect(held).toBeGreaterThan(2_500);
  console.info(`[r11] legacy: ping held ${Math.round(held)} ms`);
}, 90_000);

test("a drop mid-upload: the retry resumes from the daemon's offset, file intact", async () => {
  const client = makeClient();
  await client.connect();
  const bytes = randomBytes(PHOTO_BYTES);
  let dropped = false;
  let firstAttemptMax = 0;
  const first = client.uploadFile({
    fileName: "photo.jpg",
    mimeType: "image/jpeg",
    bytes,
    resumeKey: "msg-2:photo-1",
    onProgress: (sent) => {
      firstAttemptMax = sent;
      if (!dropped && sent >= PHOTO_BYTES / 2) {
        dropped = true;
        proxy.dropAll();
      }
    },
  });
  await expect(first).rejects.toThrow();
  expect(dropped).toBe(true);
  // The outbox retries with the same key once the client is back.
  await client.connect();
  const retryProgress: number[] = [];
  const result = await client.uploadFile({
    fileName: "photo.jpg",
    mimeType: "image/jpeg",
    bytes,
    resumeKey: "msg-2:photo-1",
    onProgress: (sent) => retryProgress.push(sent),
  });
  expect(result.error).toBeNull();
  await expect(readFile(result.file!.path)).resolves.toEqual(bytes);
  // The first ack of the retry is the offset the daemon held: no byte before it went again.
  expect(retryProgress[0]).toBeGreaterThanOrEqual(PHOTO_BYTES / 2);
  expect(retryProgress[0]).toBeLessThanOrEqual(firstAttemptMax);
}, 120_000);

test("PASEO_UPLOAD_ACKS=0 on the daemon: no uploadAcks feature, the client uses the old path", async () => {
  const previous = process.env.PASEO_UPLOAD_ACKS;
  process.env.PASEO_UPLOAD_ACKS = "0";
  try {
    const client = makeClient();
    await client.connect();
    const acks: number[] = [];
    const off = client.on("file.upload.ack", (message) => acks.push(message.payload.offset));
    const bytes = randomBytes(64 * 1024);
    const result = await client.uploadFile({
      fileName: "photo.jpg",
      mimeType: "image/jpeg",
      bytes,
      resumeKey: "msg-3:photo-1",
    });
    off();
    expect(result.error).toBeNull();
    expect(acks).toEqual([]);
    await expect(readFile(result.file!.path)).resolves.toEqual(bytes);
  } finally {
    if (previous === undefined) delete process.env.PASEO_UPLOAD_ACKS;
    else process.env.PASEO_UPLOAD_ACKS = previous;
  }
}, 90_000);
