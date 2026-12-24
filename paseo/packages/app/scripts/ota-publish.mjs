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
 * Safety (OL1): before signing, the native side of the commit being published must equal the
 * native side of the commit the build was made from (ota-builds.json; ota-native-fingerprint.mjs).
 * Otherwise it refuses: that JS needs a new TestFlight build, not an OTA update.
 *
 * Rollback, back to the JS built into the app:
 *   node scripts/ota-publish.mjs --rollback-to-embedded --platform ios \
 *     --runtime-version <rv> --key private-key.pem --asset-base-url <as above> --out <paseoHome>/ota
 * replaces the runtime's update with a signed manifest dated 2000-01-01 (rollbackManifest). Why
 * not protocol 1's rollBackToEmbedded directive: our builds set disableAntiBrickingMeasures and a
 * URL override, so expo-updates treats them as having no embedded update and answers that
 * directive with "no update" (CheckForUpdateProcedure: rollbackNoEmbedded). The old manifest gets
 * the same answer from every phone (it is older than anything running), on any daemon version,
 * and src/ota/ota-sync.ts then clears the URL override. With the override gone, expo-updates only
 * launches updates of the placeholder URL's scope, so the next cold start runs the embedded bundle.
 *
 * An unmerged preview (ota-preview.sh --unmerged) is a normal update with its name in
 * metadata.preview (--preview <name>); the app shows it (src/ota/preview-start.ts).
 *
 * Update ids: the same bundle on the same runtime keeps its id, so publishing it twice is no second
 * download. The exception is a bundle that comes BACK after another update was served (a preview
 * taken back, a revert): phones may still have it under its old id, and expo-updates never changes
 * the date of an update it already has (AppLoader: "existingUpdate.status == .StatusReady"), so it
 * would go on starting the newer one. Whatever replaces a different update gets an id of its own.
 *
 * Manifest format: https://docs.expo.dev/technical-specs/expo-updates-1/ (protocol 1).
 */
import { execFileSync } from "node:child_process";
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
import {
  checkNativeMatch,
  dirtyNativeInputs,
  uncoveredNativePackages,
} from "./ota-native-fingerprint.mjs";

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
 *   expoClient: any, createdAt?: string, preview?: string }} input
 */
export function buildManifest({
  dist,
  platform,
  runtimeVersion,
  assetBaseUrl,
  expoClient,
  createdAt,
  preview,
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
    metadata: preview ? { preview } : {},
    // Constants.expoConfig in the updated app comes from here, not the binary.
    extra: { expoClient },
  };
  return { manifest, copies };
}

/** The manifest a daemon folder serves now, or null when it serves none. */
export function servedManifest(target) {
  const file = path.join(target, "manifest.json");
  return existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : null;
}

/** `manifest` with an id no phone has yet when it replaces a different update (top of this file). */
export function idForReplacing(manifest, served) {
  const same =
    !served ||
    (served.launchAsset.hash === manifest.launchAsset.hash &&
      served.metadata?.preview === manifest.metadata.preview);
  if (same) return { ...manifest, id: served?.id ?? manifest.id };
  const salted = `${manifest.launchAsset.hash}\n${manifest.createdAt}`;
  return { ...manifest, id: updateIdFor(salted, manifest.runtimeVersion) };
}

/**
 * Serve an update that was published before again: the same files under a new id and date, so
 * phones on a newer update take it. Refuses when a file is missing or not what the manifest says.
 * @param {{ from: string, out: string, platform: string, runtimeVersion: string,
 *   privateKeyPem: string, createdAt?: string }} input
 */
export function republishUpdate({ from, out, platform, runtimeVersion, privateKeyPem, createdAt }) {
  const old = servedManifest(from);
  if (!old || old.runtimeVersion !== runtimeVersion) {
    throw new Error(`no ${runtimeVersion} update in ${from}`);
  }
  const copies = new Map();
  for (const asset of [old.launchAsset, ...old.assets]) {
    const fileName = path.posix.basename(new URL(asset.url).pathname);
    const source = path.join(from, "assets", fileName);
    if (!existsSync(source) || sha256Base64Url(readFileSync(source)) !== asset.hash) {
      throw new Error(`${source} is missing or damaged`);
    }
    copies.set(fileName, source);
  }
  const now = createdAt ?? new Date().toISOString();
  const manifest = {
    ...old,
    createdAt: now,
    id: updateIdFor(`${old.launchAsset.hash}\n${now}`, runtimeVersion),
  };
  return publishUpdate({ out, platform, runtimeVersion, manifest, copies, privateKeyPem });
}

/** Older than any build or update: every phone's selection policy says "not newer". */
export const ROLLBACK_CREATED_AT = "2000-01-01T00:00:00.000Z";

/**
 * The rollback "update": signed, valid, and never taken (see the top of this file). Its launch
 * asset does not exist, so even a phone that did try to download it would fail and clear the
 * override, which also ends on the embedded bundle.
 */
export function rollbackManifest({ runtimeVersion, assetBaseUrl }) {
  if (!SAFE_SEGMENT.test(runtimeVersion)) throw new Error(`Bad runtime version: ${runtimeVersion}`);
  const base = assetBaseUrl.replace(/\/+$/, "");
  return {
    id: updateIdFor("rollback-to-embedded", runtimeVersion),
    createdAt: ROLLBACK_CREATED_AT,
    runtimeVersion,
    launchAsset: {
      hash: sha256Base64Url(Buffer.alloc(0)),
      key: "rollback-to-embedded",
      contentType: "application/javascript",
      url: `${base}/rollback-to-embedded.js`,
    },
    assets: [],
    metadata: { rollbackToEmbedded: "true" },
    extra: {},
  };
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

const BUILDS_FILE = path.resolve(import.meta.dirname, "..", "ota-builds.json");

function gitHead(appDir) {
  return execFileSync("git", ["rev-parse", "HEAD"], { cwd: appDir, encoding: "utf8" }).trim();
}

/**
 * The publish-time checks (OL1): a clean native tree, every installed native package covered by the
 * fingerprint, and the same native side as the runtime's build. Throws with the reason.
 * @param {{ appDir: string, commit: string, runtimeVersion: string, builds: Record<string, any>,
 *   nodeModulesDir?: string }} input
 */
export function checkPublishable({ appDir, commit, runtimeVersion, builds, nodeModulesDir }) {
  const dirty = dirtyNativeInputs(appDir);
  if (dirty.length) {
    throw new Error(
      `uncommitted changes to native inputs: commit or drop them first\n  ${dirty.join("\n  ")}`,
    );
  }
  if (nodeModulesDir) {
    const uncovered = uncoveredNativePackages(nodeModulesDir);
    if (uncovered.length) {
      throw new Error(
        `native packages outside the fingerprint rule (widen isNativePackage): ${uncovered.join(", ")}`,
      );
    }
  }
  return checkNativeMatch({ appDir, commit, runtimeVersion, builds });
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
      "app-dir": { type: "string" },
      "source-commit": { type: "string" },
      preview: { type: "string" },
      builds: { type: "string", default: BUILDS_FILE },
      "skip-native-check": { type: "boolean", default: false },
      "rollback-to-embedded": { type: "boolean", default: false },
    },
  });
  const rollback = values["rollback-to-embedded"];
  const required = rollback
    ? ["runtime-version", "key", "asset-base-url", "out"]
    : ["dist", "runtime-version", "key", "asset-base-url", "out"];
  for (const name of required) {
    if (!values[name])
      throw new Error(
        `--${name} is required (see the top of ${path.basename(import.meta.filename)})`,
      );
  }
  const runtimeVersion = values["runtime-version"];
  const privateKeyPem = readFileSync(values.key, "utf8");
  if (rollback) {
    const manifest = rollbackManifest({ runtimeVersion, assetBaseUrl: values["asset-base-url"] });
    publishUpdate({
      out: values.out,
      platform: values.platform,
      runtimeVersion,
      manifest,
      copies: new Map(),
      privateKeyPem,
    });
    process.stdout.write(
      `published rollback ${manifest.id} for ${values.platform} ${runtimeVersion}: phones run the embedded bundle from their next cold start after their next check\n`,
    );
    return;
  }
  const appDir = path.resolve(values["app-dir"] ?? path.resolve(import.meta.dirname, ".."));
  if (values["skip-native-check"]) {
    if (runtimeVersion.startsWith("public-")) {
      throw new Error(
        "--skip-native-check is for your own builds, never a public (TestFlight) runtime",
      );
    }
    process.stderr.write("ota-publish: WARNING native check skipped\n");
  } else {
    const commit = values["source-commit"] ?? gitHead(appDir);
    const builds = JSON.parse(readFileSync(values.builds, "utf8"));
    const { record, current } = checkPublishable({
      appDir,
      commit,
      runtimeVersion,
      builds,
      nodeModulesDir: path.resolve(appDir, "..", "..", "node_modules"),
    });
    process.stdout.write(
      `native check: ${current.commit.slice(0, 10)} has the native side of build ${runtimeVersion} (${record.commit.slice(0, 10)}), fingerprint ${current.fingerprint.slice(0, 12)}\n`,
    );
  }
  const expoConfigPath = values["expo-config"] ?? path.join(values.dist, "expo-config.json");
  const expoClient = JSON.parse(readFileSync(expoConfigPath, "utf8"));
  if (expoClient.runtimeVersion !== undefined && expoClient.runtimeVersion !== runtimeVersion) {
    throw new Error(
      `expo config says runtimeVersion ${JSON.stringify(expoClient.runtimeVersion)}, not ${runtimeVersion}: export from the build's own settings`,
    );
  }
  const { manifest: built, copies } = buildManifest({
    dist: values.dist,
    platform: values.platform,
    runtimeVersion,
    assetBaseUrl: values["asset-base-url"],
    expoClient,
    preview: values.preview,
  });
  const served = servedManifest(path.join(values.out, values.platform, runtimeVersion));
  const manifest = idForReplacing(built, served);
  publishUpdate({
    out: values.out,
    platform: values.platform,
    runtimeVersion,
    manifest,
    copies,
    privateKeyPem,
  });
  process.stdout.write(
    `published ${manifest.id} for ${values.platform} ${runtimeVersion} (${copies.size} files)\n`,
  );
}

if (process.argv[1] && path.resolve(process.argv[1]) === import.meta.filename) {
  main();
}
