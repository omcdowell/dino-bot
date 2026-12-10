import { createHash, generateKeyPairSync, sign, verify } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { once } from "node:events";
import express from "express";
import pino from "pino";
import { afterEach, beforeEach, describe, expect, test } from "vitest";

import { mountOtaUpdates } from "./ota-routes.js";

const logger = pino({ level: "silent" });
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
  const app = express();
  mountOtaUpdates(app, { paseoHome: home, logger });
  server = http.createServer(app);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  port = (server.address() as { port: number }).port;
});

afterEach(async () => {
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
    const res = await get(`/api/ota/assets/ios/${RUNTIME}/bundle.hbc`);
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
