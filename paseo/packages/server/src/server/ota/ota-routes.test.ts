import { createHash, generateKeyPairSync, sign, verify } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { once } from "node:events";
import express from "express";
import pino from "pino";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { OTA_LAST_HEADER, OtaAssetLog, mountOtaUpdates } from "./ota-routes.js";

/** Every log line the routes write, parsed. */
let logLines: Array<Record<string, unknown>> = [];
const logger = pino(
  { level: "info" },
  {
    write: (line: string) => {
      logLines.push(JSON.parse(line) as Record<string, unknown>);
    },
  },
);
/**
 * The routes' asset log, observable: the server records a finished asset in the response's
 * `close` handler, which can run after the client already has the whole body. A test that reads
 * the log after an asset request waits for that record first (getAsset).
 */
class ObservedAssetLog extends OtaAssetLog {
  private readonly waiters = new Map<string, Array<() => void>>();

  override assetFinished(...args: Parameters<OtaAssetLog["assetFinished"]>): void {
    super.assetFinished(...args);
    const file = args[3];
    const waiting = this.waiters.get(file) ?? [];
    this.waiters.delete(file);
    for (const resolve of waiting) resolve();
  }

  /** Resolves when the server next records `file` as finished. Call before requesting it. */
  nextFinished(file: string): Promise<void> {
    return new Promise((resolve) => {
      this.waiters.set(file, [...(this.waiters.get(file) ?? []), resolve]);
    });
  }
}

let assetLog: ObservedAssetLog;
const linesWith = (msg: string) => logLines.filter((l) => l.msg === msg);
const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const BUNDLE = Buffer.from('console.log("fixed");\n');
const RUNTIME = "public-22";

interface Snapshot {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: Buffer;
}

let home: string;
let server: http.Server;
let port: number;

async function get(requestPath: string, headers: Record<string, string> = {}): Promise<Snapshot> {
  const res = await new Promise<http.IncomingMessage>((resolve, reject) => {
    const req = http.request(
      { hostname: "127.0.0.1", port, path: requestPath, method: "GET", headers },
      resolve,
    );
    req.on("error", reject);
    req.end();
  });
  const chunks: Buffer[] = [];
  res.on("data", (chunk: Buffer) => chunks.push(chunk));
  await once(res, "end");
  return { status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) };
}

/** GET one asset, and return once the server has also recorded it in `log`. */
async function getAsset(file: string, log: ObservedAssetLog = assetLog): Promise<Snapshot> {
  const finished = log.nextFinished(file);
  const res = await get(`/api/ota/assets/ios/${RUNTIME}/${file}`);
  await finished;
  return res;
}

function manifestFor(runtimeVersion: string, id = "0b1c2d3e-0000-4000-8000-000000000001") {
  return {
    id,
    createdAt: "2026-12-09T00:00:00.000Z",
    runtimeVersion,
    launchAsset: {
      hash: createHash("sha256").update(BUNDLE).digest("base64url"),
      key: "bundle",
      contentType: "application/javascript",
      url: `http://daemon.invalid/api/ota/assets/ios/${runtimeVersion}/bundle.hbc`,
    },
    assets: [],
    metadata: {},
    extra: {},
  };
}

/** What scripts/ota-publish.mjs writes, signed with `key`. */
function publish(input: {
  runtimeFolder: string;
  manifest: object;
  key?: typeof privateKey | null;
}): Buffer {
  const dir = path.join(home, "ota", "ios", input.runtimeFolder);
  mkdirSync(path.join(dir, "assets"), { recursive: true });
  const bytes = Buffer.from(JSON.stringify(input.manifest));
  writeFileSync(path.join(dir, "manifest.json"), bytes);
  if (input.key !== null) {
    const sig = sign("sha256", bytes, input.key ?? privateKey).toString("base64");
    writeFileSync(path.join(dir, "manifest.sig"), `sig="${sig}", keyid="main"\n`);
  }
  writeFileSync(path.join(dir, "assets", "bundle.hbc"), BUNDLE);
  return bytes;
}

/** The manifest part of a multipart/mixed response, as expo-updates splits it. */
function manifestPart(res: Snapshot): { headers: Record<string, string>; body: Buffer } {
  const boundary = /boundary=([^;]+)/.exec(String(res.headers["content-type"]))?.[1];
  expect(boundary).toBeTruthy();
  const text = res.body.toString("latin1");
  const parts = text.split(`--${boundary}`).filter((p) => p.startsWith("\r\n"));
  const manifest = parts.find((p) => p.includes('name="manifest"'));
  if (!manifest) throw new Error("no manifest part");
  const [rawHeaders, ...rest] = manifest.slice(2).split("\r\n\r\n");
  const headers: Record<string, string> = {};
  for (const line of rawHeaders.split("\r\n")) {
    const i = line.indexOf(":");
    headers[line.slice(0, i).trim().toLowerCase()] = line.slice(i + 1).trim();
  }
  const body = rest.join("\r\n\r\n").replace(/\r\n$/, "");
  return { headers, body: Buffer.from(body, "latin1") };
}

const phoneHeaders = {
  "expo-platform": "ios",
  "expo-runtime-version": RUNTIME,
  "expo-protocol-version": "1",
};

beforeEach(async () => {
  home = mkdtempSync(path.join(os.tmpdir(), "paseo-ota-"));
  logLines = [];
  assetLog = new ObservedAssetLog(logger, 60_000);
  const app = express();
  mountOtaUpdates(app, { paseoHome: home, logger, assetLog });
  server = http.createServer(app);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  port = (server.address() as { port: number }).port;
});

afterEach(async () => {
  assetLog.flushAll();
  server.close();
  await once(server, "close");
  rmSync(home, { recursive: true, force: true });
});

describe("OTA manifest", () => {
  test("no update published for this runtime: 204 with protocol 1", async () => {
    const res = await get("/api/ota/manifest", phoneHeaders);
    expect(res.status).toBe(204);
    expect(res.headers["expo-protocol-version"]).toBe("1");
  });

  test("serves the published manifest byte for byte with a signature that verifies", async () => {
    const bytes = publish({ runtimeFolder: RUNTIME, manifest: manifestFor(RUNTIME) });
    const res = await get("/api/ota/manifest", phoneHeaders);
    expect(res.status).toBe(200);
    expect(res.headers["expo-protocol-version"]).toBe("1");
    expect(String(res.headers["content-type"])).toMatch(/^multipart\/mixed; boundary=/);
    const part = manifestPart(res);
    expect(part.body.equals(bytes)).toBe(true);
    const sig = /sig="([^"]+)"/.exec(part.headers["expo-signature"])?.[1] ?? "";
    expect(part.headers["expo-signature"]).toContain('keyid="main"');
    expect(verify("sha256", part.body, publicKey, Buffer.from(sig, "base64"))).toBe(true);
  });

  test("the phone already runs this update: 204", async () => {
    const manifest = manifestFor(RUNTIME);
    publish({ runtimeFolder: RUNTIME, manifest });
    const res = await get("/api/ota/manifest", {
      ...phoneHeaders,
      "expo-current-update-id": manifest.id,
    });
    expect(res.status).toBe(204);
  });

  test("another native build gets nothing", async () => {
    publish({ runtimeFolder: RUNTIME, manifest: manifestFor(RUNTIME) });
    const res = await get("/api/ota/manifest", {
      ...phoneHeaders,
      "expo-runtime-version": "public-21",
    });
    expect(res.status).toBe(204);
  });

  test("a manifest for another runtime copied into this folder is not served", async () => {
    publish({ runtimeFolder: RUNTIME, manifest: manifestFor("public-21") });
    const res = await get("/api/ota/manifest", phoneHeaders);
    expect(res.status).toBe(204);
  });

  test("an unsigned update is never served", async () => {
    publish({ runtimeFolder: RUNTIME, manifest: manifestFor(RUNTIME), key: null });
    const res = await get("/api/ota/manifest", phoneHeaders);
    expect(res.status).toBe(204);
  });

  test("missing or malformed phone headers: 400", async () => {
    expect((await get("/api/ota/manifest")).status).toBe(400);
    expect(
      (await get("/api/ota/manifest", { ...phoneHeaders, "expo-runtime-version": "../x" })).status,
    ).toBe(400);
    expect(
      (await get("/api/ota/manifest", { ...phoneHeaders, "expo-protocol-version": "0" })).status,
    ).toBe(400);
  });
});

describe("OTA assets", () => {
  test("serves a published asset whose hash matches the signed manifest", async () => {
    const manifest = manifestFor(RUNTIME);
    publish({ runtimeFolder: RUNTIME, manifest });
    // getAsset, so afterEach never closes the server while this response is still open.
    const res = await getAsset("bundle.hbc");
    expect(res.status).toBe(200);
    expect(res.headers["content-type"]).toBe("application/javascript");
    expect(createHash("sha256").update(res.body).digest("base64url")).toBe(
      manifest.launchAsset.hash,
    );
  });

  test("refuses paths outside the update folder and unknown files", async () => {
    publish({ runtimeFolder: RUNTIME, manifest: manifestFor(RUNTIME) });
    expect((await get(`/api/ota/assets/ios/${RUNTIME}/..%2Fmanifest.sig`)).status).toBe(400);
    expect((await get(`/api/ota/assets/ios/${RUNTIME}/manifest.sig`)).status).toBe(404);
    expect((await get(`/api/ota/assets/web/${RUNTIME}/bundle.hbc`)).status).toBe(400);
  });
});

describe("OTA log lines", () => {
  const ASSET_URL = (file: string) => `http://daemon.invalid/api/ota/assets/ios/${RUNTIME}/${file}`;

  function publishTwoFiles() {
    const manifest = {
      ...manifestFor(RUNTIME),
      assets: [{ key: "font", url: ASSET_URL("font.ttf") }],
    };
    publish({ runtimeFolder: RUNTIME, manifest });
    writeFileSync(path.join(home, "ota", "ios", RUNTIME, "assets", "font.ttf"), Buffer.alloc(100));
    return manifest;
  }

  test("a 204 is logged with the client address and the app's last sync outcome", async () => {
    await get("/api/ota/manifest", { ...phoneHeaders, [OTA_LAST_HEADER]: "refused:offline" });
    const [line] = linesWith("OTA manifest: no update");
    expect(line).toMatchObject({
      client: "127.0.0.1",
      status: 204,
      reason: "none-published",
      lastSync: "refused:offline",
      runtimeVersion: RUNTIME,
    });
  });

  test("the phone already runs the update: 204 logged as already-running", async () => {
    const manifest = manifestFor(RUNTIME);
    publish({ runtimeFolder: RUNTIME, manifest });
    await get("/api/ota/manifest", { ...phoneHeaders, "expo-current-update-id": manifest.id });
    expect(linesWith("OTA manifest: no update")[0]).toMatchObject({
      reason: "already-running",
      currentUpdateId: manifest.id,
    });
  });

  test("a 200 is logged with the client address and the last sync outcome", async () => {
    const manifest = manifestFor(RUNTIME);
    publish({ runtimeFolder: RUNTIME, manifest });
    await get("/api/ota/manifest", { ...phoneHeaders, [OTA_LAST_HEADER]: "downloaded:0b1c2d3e" });
    expect(linesWith("Serving OTA update manifest")[0]).toMatchObject({
      client: "127.0.0.1",
      status: 200,
      updateId: manifest.id,
      lastSync: "downloaded:0b1c2d3e",
    });
  });

  test("a full download is ONE summary line, logged as soon as every file was fetched", async () => {
    const manifest = publishTwoFiles();
    await get("/api/ota/manifest", phoneHeaders);
    await getAsset("bundle.hbc");
    expect(linesWith("OTA update assets served")).toHaveLength(0);
    await getAsset("font.ttf");
    const lines = linesWith("OTA update assets served");
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({
      client: "127.0.0.1",
      updateId: manifest.id,
      files: 2,
      manifestFiles: 2,
      notRequested: 0,
      bytes: BUNDLE.length + 100,
      aborted: 0,
      reason: "all-requested",
    });
  });

  test("a download cut short is summarised when the phone asks for the manifest again", async () => {
    publishTwoFiles();
    await get("/api/ota/manifest", phoneHeaders);
    await getAsset("bundle.hbc");
    await get("/api/ota/manifest", phoneHeaders);
    expect(linesWith("OTA update assets served")).toEqual([
      expect.objectContaining({ files: 1, notRequested: 1, reason: "next-manifest" }),
    ]);
  });

  test("a download cut short is summarised once the client goes quiet", async () => {
    publishTwoFiles();
    // Its own daemon with a short quiet period, so the other tests never race the timer.
    const quickLog = new ObservedAssetLog(logger, 20);
    const app = express();
    mountOtaUpdates(app, { paseoHome: home, logger, assetLog: quickLog });
    const quick = http.createServer(app);
    quick.listen(0, "127.0.0.1");
    await once(quick, "listening");
    const mainPort = port;
    port = (quick.address() as { port: number }).port;
    try {
      await get("/api/ota/manifest", phoneHeaders);
      await getAsset("bundle.hbc", quickLog);
      // The quiet-period timer starts when the server records the file; wait for it to fire.
      await vi.waitFor(() => expect(linesWith("OTA update assets served")).toHaveLength(1));
      expect(linesWith("OTA update assets served")[0]).toMatchObject({ files: 1, reason: "idle" });
    } finally {
      port = mainPort;
      quick.close();
      await once(quick, "close");
    }
  });

  test("a manifest with no asset requests after it logs no asset line", async () => {
    publishTwoFiles();
    await get("/api/ota/manifest", phoneHeaders);
    await get("/api/ota/manifest", phoneHeaders);
    assetLog.flushAll();
    expect(linesWith("OTA update assets served")).toHaveLength(0);
  });
});
