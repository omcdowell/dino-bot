#!/usr/bin/env node
/**
 * Publish a signed over-the-air JS update for the phone app (R18), for a daemon to serve
 * (packages/server/src/server/ota/ota-routes.ts). Signing happens HERE, on the machine that holds
 * the code-signing key (release CI, or a developer for their own build); the daemon never sees it.
 *
 *   npx expo export --platform ios --output-dir dist-ota          # the JS fix, from the build's branch
 *   npx expo config --json --type public > dist-ota/expo-config.json
 *   node scripts/ota-publish.mjs --dist dist-ota --platform ios \
 *     --runtime-version <the build's runtimeVersion> --key private-key.pem \
 *     --asset-base-url http://<daemon host>:<port>/api/ota/assets \
 *     --out <paseoHome>/ota
 *
 * Writes <out>/<platform>/<runtimeVersion>/{manifest.json, manifest.sig, assets/*}, replacing the
 * previous update for that runtime in one rename. `--asset-base-url` is inside the signed manifest:
 * for a release it is a public, content-addressed host (the release's assets); for a developer's own
 * build it can be the daemon itself, as above (append /<platform>/<runtimeVersion>).
 *
 * Manifest format: https://docs.expo.dev/technical-specs/expo-updates-1/ (protocol 1).
 */
import { createHash, createPrivateKey, sign } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";

export const KEY_ID = "main";
const SAFE_SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,63}$/;

const CONTENT_TYPES = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  svg: "image/svg+xml",
  ttf: "font/ttf",
  otf: "font/otf",
  woff: "font/woff",
  woff2: "font/woff2",
  json: "application/json",
  wav: "audio/wav",
  mp3: "audio/mpeg",
  m4a: "audio/mp4",
};

/** base64url sha256, as expo-updates checks it. */
function sha256Base64Url(bytes) {
  return createHash("sha256").update(bytes).digest("base64url");
}

/** A stable UUID for one bundle on one runtime (same input, same id). */
export function updateIdFor(bundleHash, runtimeVersion) {
  const hex = createHash("sha256").update(`${runtimeVersion}\n${bundleHash}`).digest("hex");
  const variant = ((parseInt(hex[16], 16) & 0x3) | 0x8).toString(16);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-${variant}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

/**
 * The manifest for an `expo export` folder, and the files to copy (asset file name -> source).
 * Pure apart from reading `dist`.
 * @param {{ dist: string, platform: string, runtimeVersion: string, assetBaseUrl: string,
 *   expoClient: any, createdAt?: string }} input
 */
export function buildManifest({
  dist,
  platform,
  runtimeVersion,
  assetBaseUrl,
  expoClient,
  createdAt,
}) {
  if (!SAFE_SEGMENT.test(runtimeVersion)) throw new Error(`Bad runtime version: ${runtimeVersion}`);
  const metadata = JSON.parse(readFileSync(path.join(dist, "metadata.json"), "utf8"));
  const files = metadata?.fileMetadata?.[platform];
  if (!files?.bundle) throw new Error(`No ${platform} bundle in ${dist}/metadata.json`);
  const base = assetBaseUrl.replace(/\/+$/, "");
  const copies = new Map();

  function describe(relPath, ext, isLaunch) {
    const bytes = readFileSync(path.join(dist, relPath));
    const key = createHash("md5").update(bytes).digest("hex");
    const fileName = `${key}.${ext}`;
    copies.set(fileName, path.join(dist, relPath));
    return {
      hash: sha256Base64Url(bytes),
      key,
      contentType: isLaunch
        ? "application/javascript"
        : (CONTENT_TYPES[ext] ?? "application/octet-stream"),
      ...(isLaunch ? {} : { fileExtension: `.${ext}` }),
      url: `${base}/${fileName}`,
    };
  }

  const bundleExt = path.extname(files.bundle).slice(1) || "js";
  const launchAsset = describe(files.bundle, bundleExt, true);
  const assets = (files.assets ?? []).map((a) => describe(a.path, a.ext, false));
  const manifest = {
    id: updateIdFor(launchAsset.hash, runtimeVersion),
    createdAt: createdAt ?? new Date().toISOString(),
    runtimeVersion,
    launchAsset,
    assets,
    metadata: {},
    // Constants.expoConfig in the updated app comes from here, not the binary.
    extra: { expoClient },
  };
  return { manifest, copies };
}

/** The expo-signature value for these exact manifest bytes (RSA PKCS#1 v1.5, SHA-256). */
export function signManifest(manifestBytes, privateKeyPem) {
  const signature = sign("sha256", manifestBytes, createPrivateKey(privateKeyPem)).toString(
    "base64",
  );
  return `sig="${signature}", keyid="${KEY_ID}"`;
}

/** Write the signed update for one runtime, replacing the previous one in one rename. -> manifest */
export function publishUpdate({ out, platform, runtimeVersion, manifest, copies, privateKeyPem }) {
  const target = path.join(out, platform, runtimeVersion);
  const staging = `${target}.staging-${process.pid}`;
  rmSync(staging, { recursive: true, force: true });
  mkdirSync(path.join(staging, "assets"), { recursive: true });
  for (const [fileName, source] of copies) {
    copyFileSync(source, path.join(staging, "assets", fileName));
  }
  const manifestBytes = Buffer.from(JSON.stringify(manifest));
  writeFileSync(path.join(staging, "manifest.json"), manifestBytes);
  writeFileSync(
    path.join(staging, "manifest.sig"),
    `${signManifest(manifestBytes, privateKeyPem)}\n`,
  );
  const previous = `${target}.previous-${process.pid}`;
  if (existsSync(target)) renameSync(target, previous);
  renameSync(staging, target);
  rmSync(previous, { recursive: true, force: true });
  return manifest;
}

function main() {
  const { values } = parseArgs({
    options: {
      dist: { type: "string" },
      platform: { type: "string", default: "ios" },
      "runtime-version": { type: "string" },
      key: { type: "string" },
      "asset-base-url": { type: "string" },
      "expo-config": { type: "string" },
      out: { type: "string" },
    },
  });
  for (const name of ["dist", "runtime-version", "key", "asset-base-url", "out"]) {
    if (!values[name])
      throw new Error(
        `--${name} is required (see the top of ${path.basename(import.meta.filename)})`,
      );
  }
  const expoConfigPath = values["expo-config"] ?? path.join(values.dist, "expo-config.json");
  const expoClient = JSON.parse(readFileSync(expoConfigPath, "utf8"));
  if (
    expoClient.runtimeVersion !== undefined &&
    expoClient.runtimeVersion !== values["runtime-version"]
  ) {
    throw new Error(
      `expo config says runtimeVersion ${JSON.stringify(expoClient.runtimeVersion)}, not ${values["runtime-version"]}: export from the build's own settings`,
    );
  }
  const { manifest, copies } = buildManifest({
    dist: values.dist,
    platform: values.platform,
    runtimeVersion: values["runtime-version"],
    assetBaseUrl: values["asset-base-url"],
    expoClient,
  });
  publishUpdate({
    out: values.out,
    platform: values.platform,
    runtimeVersion: values["runtime-version"],
    manifest,
    copies,
    privateKeyPem: readFileSync(values.key, "utf8"),
  });
  process.stdout.write(
    `published ${manifest.id} for ${values.platform} ${values["runtime-version"]} (${copies.size} files)\n`,
  );
}

if (process.argv[1] && path.resolve(process.argv[1]) === import.meta.filename) {
  main();
}
