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
 *
 * Log lines (so "did the phone get it?" can be answered from the daemon log): every manifest answer,
 * 200 and 204, with the client address and the app's previous sync outcome (OTA_LAST_HEADER, sent
 * by the app's probe, packages/app/src/ota/ota-sync.ts); and ONE summary line per update per client
 * for its asset downloads (OtaAssetLog), not one per file.
 */
import { createReadStream, readFileSync, statSync } from "node:fs";
import path from "node:path";
import type { Express, Request, Response } from "express";
import type { Logger } from "pino";

export const OTA_DIRNAME = "ota";
/** The app's previous sync outcome, sent on its probe (app: ota-sync.ts OTA_LAST_HEADER). */
export const OTA_LAST_HEADER = "x-paseo-ota-last";
/** An asset batch with no request for this long is summarised even if files are still missing. */
export const OTA_ASSET_LOG_IDLE_MS = 60_000;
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
  /** File names under assets/ that the manifest points at (launch asset and assets). */
  assetFiles: string[];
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
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(manifestBytes.toString("utf8")) as Record<string, unknown>;
  } catch {
    return null;
  }
  const id = parsed.id;
  // A manifest copied into the wrong runtime folder must not reach that runtime's phones.
  if (typeof id !== "string" || parsed.runtimeVersion !== runtimeVersion) return null;
  return { id, manifestBytes, signature, assetFiles: manifestAssetFiles(parsed) };
}

function manifestAssetFiles(manifest: Record<string, unknown>): string[] {
  const entries = [
    manifest.launchAsset,
    ...(Array.isArray(manifest.assets) ? manifest.assets : []),
  ];
  const files = new Set<string>();
  for (const entry of entries) {
    const url = (entry as { url?: unknown } | null)?.url;
    if (typeof url !== "string") continue;
    const file = url.slice(url.lastIndexOf("/") + 1);
    if (SAFE_ASSET.test(file)) files.add(file);
  }
  return [...files];
}

/** The address the request came from (Express honours the daemon's trust-proxy setting). */
function clientAddress(req: Request): string {
  return req.ip ?? req.socket.remoteAddress ?? "unknown";
}

interface AssetBatch {
  client: string;
  platform: string;
  runtimeVersion: string;
  updateId: string | null;
  expected: Set<string>;
  requested: Set<string>;
  files: number;
  bytes: number;
  aborted: number;
  missing: number;
  startedAt: number;
  timer: ReturnType<typeof setTimeout> | null;
}

/**
 * Asset downloads, summarised: one line per update per client. A batch opens when a manifest is
 * served (or at the first asset request) and is logged once every file the manifest names has been
 * requested, when that client asks for a manifest again, or after OTA_ASSET_LOG_IDLE_MS with no
 * request (expo-updates skips files it already has, and an app suspended mid-download never asks
 * for the rest).
 */
export class OtaAssetLog {
  private readonly batches = new Map<string, AssetBatch>();

  constructor(
    private readonly logger: Logger,
    private readonly idleMs = OTA_ASSET_LOG_IDLE_MS,
    private readonly now: () => number = Date.now,
  ) {}

  /** A manifest answer to this client: log what the previous batch got, then expect this update. */
  manifestServed(
    client: string,
    platform: string,
    runtimeVersion: string,
    update: OtaUpdate | null,
  ): void {
    const key = this.key(client, platform, runtimeVersion);
    this.flush(key, "next-manifest");
    if (update) this.open(key, client, platform, runtimeVersion, update);
  }

  assetFinished(
    client: string,
    platform: string,
    runtimeVersion: string,
    file: string,
    outcome: { bytes: number; aborted: boolean } | "missing",
  ): void {
    const key = this.key(client, platform, runtimeVersion);
    const batch = this.batches.get(key) ?? this.open(key, client, platform, runtimeVersion, null);
    batch.requested.add(file);
    if (outcome === "missing") {
      batch.missing += 1;
    } else {
      batch.files += 1;
      batch.bytes += outcome.bytes;
      if (outcome.aborted) batch.aborted += 1;
    }
    if (batch.expected.size > 0 && [...batch.expected].every((f) => batch.requested.has(f))) {
      this.flush(key, "all-requested");
      return;
    }
    this.armTimer(key, batch);
  }

  /** Log every open batch now (daemon shutdown, tests). */
  flushAll(): void {
    for (const key of this.batches.keys()) this.flush(key, "flush");
  }

  private key(client: string, platform: string, runtimeVersion: string): string {
    return `${client}|${platform}|${runtimeVersion}`;
  }

  private open(
    key: string,
    client: string,
    platform: string,
    runtimeVersion: string,
    update: OtaUpdate | null,
  ): AssetBatch {
    const batch: AssetBatch = {
      client,
      platform,
      runtimeVersion,
      updateId: update?.id ?? null,
      expected: new Set(update?.assetFiles ?? []),
      requested: new Set(),
      files: 0,
      bytes: 0,
      aborted: 0,
      missing: 0,
      startedAt: this.now(),
      timer: null,
    };
    this.batches.set(key, batch);
    this.armTimer(key, batch);
    return batch;
  }

  private armTimer(key: string, batch: AssetBatch): void {
    if (batch.timer) clearTimeout(batch.timer);
    batch.timer = setTimeout(() => this.flush(key, "idle"), this.idleMs);
    batch.timer.unref?.();
  }

  private flush(key: string, reason: "all-requested" | "next-manifest" | "idle" | "flush"): void {
    const batch = this.batches.get(key);
    if (!batch) return;
    this.batches.delete(key);
    if (batch.timer) clearTimeout(batch.timer);
    // A manifest nobody fetched assets for (already downloaded, or the app gave up) says nothing new.
    if (batch.files === 0 && batch.missing === 0) return;
    const expectedMissing = [...batch.expected].filter((f) => !batch.requested.has(f)).length;
    this.logger.info(
      {
        client: batch.client,
        platform: batch.platform,
        runtimeVersion: batch.runtimeVersion,
        updateId: batch.updateId,
        files: batch.files,
        manifestFiles: batch.expected.size || null,
        notRequested: batch.expected.size ? expectedMissing : null,
        bytes: batch.bytes,
        aborted: batch.aborted,
        notFound: batch.missing,
        ms: this.now() - batch.startedAt,
        reason,
      },
      "OTA update assets served",
    );
  }
}

function noUpdate(res: Response): void {
  res.setHeader("expo-protocol-version", "1");
  res.setHeader("expo-sfv-version", "0");
  res.setHeader("cache-control", "private, max-age=0");
  res.status(204).end();
}

export function handleOtaManifest(otaRoot: string, logger: Logger, assetLog?: OtaAssetLog) {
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
    const client = clientAddress(req);
    const currentUpdateId = header(req, "expo-current-update-id");
    const lastSync = header(req, OTA_LAST_HEADER)?.slice(0, 200) ?? null;
    const update = readOtaUpdate(otaRoot, platform, runtimeVersion);
    if (!update || currentUpdateId === update.id) {
      assetLog?.manifestServed(client, platform, runtimeVersion, null);
      logger.info(
        {
          client,
          platform,
          runtimeVersion,
          currentUpdateId,
          lastSync,
          status: 204,
          reason: update ? "already-running" : "none-published",
        },
        "OTA manifest: no update",
      );
      noUpdate(res);
      return;
    }
    assetLog?.manifestServed(client, platform, runtimeVersion, update);
    logger.info(
      {
        client,
        platform,
        runtimeVersion,
        updateId: update.id,
        currentUpdateId,
        lastSync,
        status: 200,
      },
      "Serving OTA update manifest",
    );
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

export function handleOtaAsset(otaRoot: string, assetLog?: OtaAssetLog) {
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
    const client = clientAddress(req);
    const filePath = path.join(otaRoot, platform, runtimeVersion, "assets", file);
    let size: number;
    try {
      const st = statSync(filePath);
      if (!st.isFile()) throw new Error("not a file");
      size = st.size;
    } catch {
      assetLog?.assetFinished(client, platform, runtimeVersion, file, "missing");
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
    res.once("close", () => {
      const aborted = !res.writableFinished;
      assetLog?.assetFinished(client, platform, runtimeVersion, file, {
        bytes: aborted ? 0 : size,
        aborted,
      });
    });
    createReadStream(filePath).pipe(res);
  };
}

export function mountOtaUpdates(
  app: Express,
  options: { paseoHome: string; logger: Logger; assetLog?: OtaAssetLog },
): void {
  const otaRoot = path.join(options.paseoHome, OTA_DIRNAME);
  const assetLog = options.assetLog ?? new OtaAssetLog(options.logger);
  app.get("/api/ota/manifest", handleOtaManifest(otaRoot, options.logger, assetLog));
  app.get("/api/ota/assets/:platform/:runtimeVersion/:file", handleOtaAsset(otaRoot, assetLog));
}
