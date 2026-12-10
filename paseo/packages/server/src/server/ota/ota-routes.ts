/**
 * Self-hosted Expo Updates (protocol v1) served by the daemon (R18).
 *
 * The daemon only SERVES updates; it never signs them and holds no key. An update is published
 * into `<paseoHome>/ota/<platform>/<runtimeVersion>/` by `packages/app/scripts/ota-publish.mjs`
 * (release CI, or a developer for their own build) as:
 *
 *   manifest.json   the manifest, byte for byte as signed
 *   manifest.sig    the `expo-signature` value: sig="<base64 RSA-SHA256>", keyid="main"
 *   assets/<file>   the bundle and assets, when the manifest's URLs point back at this daemon
 *
 * The phone checks the signature against the certificate built into the app, and every asset
 * against the sha256 in the signed manifest, so plain HTTP (tailnet / LAN) cannot inject code.
 * `runtimeVersion` names one native build, so an update never reaches an incompatible binary.
 *
 * Routes (mounted before daemon auth, like the web UI: the JS is not secret and the phone's
 * expo-updates cannot send the daemon password):
 *   GET /api/ota/manifest                              expo-platform + expo-runtime-version headers
 *   GET /api/ota/assets/:platform/:runtimeVersion/:file
 */
import { createReadStream, readFileSync, statSync } from "node:fs";
import path from "node:path";
import type { Express, Request, Response } from "express";
import type { Logger } from "pino";

export const OTA_DIRNAME = "ota";
const PLATFORMS = new Set(["ios", "android"]);
// Runtime versions are ours (app.config.js otaRuntimeVersion): letters, digits, . _ + -.
const SAFE_SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,63}$/;
const SAFE_ASSET = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}(\.[A-Za-z0-9]{1,16})?$/;

const ASSET_TYPES: Record<string, string> = {
  ".js": "application/javascript",
  ".hbc": "application/javascript",
  ".bundle": "application/javascript",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".svg": "image/svg+xml",
  ".ttf": "font/ttf",
  ".otf": "font/otf",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".json": "application/json",
  ".wav": "audio/wav",
  ".mp3": "audio/mpeg",
  ".m4a": "audio/mp4",
};

export interface OtaUpdate {
  id: string;
  manifestBytes: Buffer;
  signature: string;
}

function header(req: Request, name: string): string | null {
  const raw = req.headers[name];
  const value = Array.isArray(raw) ? raw[0] : raw;
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

/** The published update for one platform and runtime, or null (none, unsigned or unreadable). */
export function readOtaUpdate(
  otaRoot: string,
  platform: string,
  runtimeVersion: string,
): OtaUpdate | null {
  if (!PLATFORMS.has(platform) || !SAFE_SEGMENT.test(runtimeVersion)) return null;
  const dir = path.join(otaRoot, platform, runtimeVersion);
  let manifestBytes: Buffer;
  let signature: string;
  try {
    manifestBytes = readFileSync(path.join(dir, "manifest.json"));
    signature = readFileSync(path.join(dir, "manifest.sig"), "utf8").trim();
  } catch {
    return null;
  }
  // Never serve an unsigned update: a signature is what the phone trusts, not this daemon.
  if (!/^sig="[A-Za-z0-9+/=]+"/.test(signature)) return null;
  let id: unknown;
  let manifestRuntime: unknown;
  try {
    const parsed = JSON.parse(manifestBytes.toString("utf8")) as Record<string, unknown>;
    id = parsed.id;
    manifestRuntime = parsed.runtimeVersion;
  } catch {
    return null;
  }
  // A manifest copied into the wrong runtime folder must not reach that runtime's phones.
  if (typeof id !== "string" || manifestRuntime !== runtimeVersion) return null;
  return { id, manifestBytes, signature };
}

function noUpdate(res: Response): void {
  res.setHeader("expo-protocol-version", "1");
  res.setHeader("expo-sfv-version", "0");
  res.setHeader("cache-control", "private, max-age=0");
  res.status(204).end();
}

export function handleOtaManifest(otaRoot: string, logger: Logger) {
  return (req: Request, res: Response): void => {
    const platform = header(req, "expo-platform") ?? String(req.query.platform ?? "");
    const runtimeVersion =
      header(req, "expo-runtime-version") ?? String(req.query["runtime-version"] ?? "");
    const protocolVersion = header(req, "expo-protocol-version") ?? "1";
    if (!PLATFORMS.has(platform) || !SAFE_SEGMENT.test(runtimeVersion)) {
      res.status(400).json({ error: "expo-platform and expo-runtime-version are required" });
      return;
    }
    if (protocolVersion !== "1") {
      res.status(400).json({ error: "Only expo-protocol-version 1 is served" });
      return;
    }
    const update = readOtaUpdate(otaRoot, platform, runtimeVersion);
    if (!update || header(req, "expo-current-update-id") === update.id) {
      noUpdate(res);
      return;
    }
    logger.info({ platform, runtimeVersion, updateId: update.id }, "Serving OTA update manifest");
    const boundary = `ota-${update.id.replace(/[^A-Za-z0-9]/g, "")}`;
    const extensions = Buffer.from(JSON.stringify({ assetRequestHeaders: {} }));
    const body = Buffer.concat([
      Buffer.from(
        `--${boundary}\r\n` +
          `Content-Type: application/json; charset=utf-8\r\n` +
          `Content-Disposition: form-data; name="manifest"\r\n` +
          `expo-signature: ${update.signature}\r\n\r\n`,
      ),
      update.manifestBytes,
      Buffer.from(
        `\r\n--${boundary}\r\n` +
          `Content-Type: application/json\r\n` +
          `Content-Disposition: form-data; name="extensions"\r\n\r\n`,
      ),
      extensions,
      Buffer.from(`\r\n--${boundary}--\r\n`),
    ]);
    res.setHeader("expo-protocol-version", "1");
    res.setHeader("expo-sfv-version", "0");
    res.setHeader("cache-control", "private, max-age=0");
    res.setHeader("content-type", `multipart/mixed; boundary=${boundary}`);
    res.status(200).end(body);
  };
}

export function handleOtaAsset(otaRoot: string) {
  return (req: Request, res: Response): void => {
    const { platform, runtimeVersion, file } = req.params as Record<string, string>;
    if (
      !PLATFORMS.has(platform) ||
      !SAFE_SEGMENT.test(runtimeVersion) ||
      !SAFE_ASSET.test(file ?? "")
    ) {
      res.status(400).json({ error: "Bad asset path" });
      return;
    }
    const filePath = path.join(otaRoot, platform, runtimeVersion, "assets", file);
    let size: number;
    try {
      const st = statSync(filePath);
      if (!st.isFile()) throw new Error("not a file");
      size = st.size;
    } catch {
      res.status(404).json({ error: "Asset not found" });
      return;
    }
    res.setHeader(
      "content-type",
      ASSET_TYPES[path.extname(file).toLowerCase()] ?? "application/octet-stream",
    );
    res.setHeader("content-length", String(size));
    // Files are named by content hash, so they never change under one name.
    res.setHeader("cache-control", "public, max-age=31536000, immutable");
    createReadStream(filePath).pipe(res);
  };
}

export function mountOtaUpdates(
  app: Express,
  options: { paseoHome: string; logger: Logger },
): void {
  const otaRoot = path.join(options.paseoHome, OTA_DIRNAME);
  app.get("/api/ota/manifest", handleOtaManifest(otaRoot, options.logger));
  app.get("/api/ota/assets/:platform/:runtimeVersion/:file", handleOtaAsset(otaRoot));
}
