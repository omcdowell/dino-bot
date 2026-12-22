import { execFileSync } from "node:child_process";
import { generateKeyPairSync, verify } from "node:crypto";
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  checkNativeMatch,
  isNativePackage,
  lockPackages,
  nativeFingerprint,
  patchPackageName,
  uncoveredNativePackages,
} from "../../scripts/ota-native-fingerprint.mjs";
import {
  checkPublishable,
  publishUpdate,
  ROLLBACK_CREATED_AT,
  rollbackManifest,
  updateIdFor,
} from "../../scripts/ota-publish.mjs";

const TMP = path.resolve(__dirname, "../../.test-tmp-ota-native-fingerprint");
rmSync(TMP, { recursive: true, force: true });
afterAll(() => rmSync(TMP, { recursive: true, force: true }));

const LOCK = (expo: string, lodash: string) => `lockfileVersion: '9.0'

importers:

  packages/app:
    dependencies:
      expo:
        specifier: ${expo}
        version: ${expo}

packages:

  '@react-native/assets@1.0.0':
    resolution: {integrity: sha512-x}

  expo@${expo}:
    resolution: {integrity: sha512-y}

  lodash@${lodash}:
    resolution: {integrity: sha512-z}

snapshots:

  expo@${expo}(react@19.0.0):
    dependencies: {}
`;

// Every git call here and in the fingerprint code is a synchronous process spawn, and a test makes
// dozens of them: under load they add up to seconds. So the repo is built once and copied per
// test, identity goes on the command line, and the host's system and global git config are kept
// out (they could add hooks, fsmonitor or signing that slow or change each call).
const IDENTITY = ["-c", "user.name=test", "-c", "user.email=test@example.invalid"];

function git(repo: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();
}

const FIXTURE = path.join(TMP, "fixture");
let fixtureBuild = "";

beforeAll(() => {
  mkdirSync(TMP, { recursive: true });
  const emptyConfig = path.join(TMP, "empty-gitconfig");
  writeFileSync(emptyConfig, "");
  vi.stubEnv("GIT_CONFIG_NOSYSTEM", "1");
  vi.stubEnv("GIT_CONFIG_GLOBAL", emptyConfig);
  const write = (rel: string, text: string) => {
    mkdirSync(path.dirname(path.join(FIXTURE, rel)), { recursive: true });
    writeFileSync(path.join(FIXTURE, rel), text);
  };
  write("paseo/packages/app/app.config.js", "module.exports = {};\n");
  write("paseo/packages/app/plugins/with-thing.js", "module.exports = (c) => c;\n");
  write("paseo/packages/app/plugins/with-thing.test.ts", "// test\n");
  write("paseo/packages/app/src/screen.ts", "export const a = 1;\n");
  write("paseo/patches/expo-file-system@19.0.21.patch", "native patch\n");
  write("paseo/patches/react-native-markdown-display@7.0.2.patch", "js patch v1\n");
  write("paseo/pnpm-lock.yaml", LOCK("54.0.33", "4.17.21"));
  git(FIXTURE, "init", "-q", "-b", "main");
  git(FIXTURE, "add", "-A");
  git(FIXTURE, ...IDENTITY, "commit", "-q", "-m", "build");
  fixtureBuild = git(FIXTURE, "rev-parse", "HEAD");
});
afterAll(() => vi.unstubAllEnvs());

/** A tiny monorepo shaped like ours: <root>/paseo/packages/app plus paseo/pnpm-lock.yaml. */
function makeRepo(name: string) {
  const root = path.join(TMP, name);
  cpSync(FIXTURE, root, { recursive: true });
  const app = path.join(root, "paseo/packages/app");
  const write = (rel: string, text: string) => writeFileSync(path.join(root, rel), text);
  // Tests only change files the build commit already tracks, so `commit -a` stages them.
  const commit = (msg: string) => {
    git(root, ...IDENTITY, "commit", "-q", "-a", "-m", msg);
    return git(root, "rev-parse", "HEAD");
  };
  return { root, app, write, commit, build: fixtureBuild };
}

describe("ota native fingerprint", () => {
  it("reads pnpm-lock packages, scoped and quoted, and names patches", () => {
    expect(lockPackages(LOCK("54.0.33", "4.17.21"))).toEqual([
      { name: "@react-native/assets", version: "1.0.0" },
      { name: "expo", version: "54.0.33" },
      { name: "lodash", version: "4.17.21" },
    ]);
    expect(
      patchPackageName("paseo/patches/@mattermost__react-native-paste-input@2.0.1.patch"),
    ).toBe("@mattermost/react-native-paste-input");
    for (const name of [
      "expo",
      "expo-updates",
      "react-native",
      "react-native-svg",
      "@shopify/react-native-skia",
      "@react-native-community/netinfo",
      "@bacons/apple-targets",
    ]) {
      expect(isNativePackage(name), name).toBe(true);
    }
    for (const name of ["lodash", "zod", "expressive"])
      expect(isNativePackage(name), name).toBe(false);
  });

  it("JS-only changes keep the build's fingerprint: the publish goes ahead", () => {
    const r = makeRepo("js-only");
    const before = nativeFingerprint({ appDir: r.app, commit: r.build });
    r.write("paseo/packages/app/src/screen.ts", "export const a = 2;\n");
    r.write("paseo/packages/app/plugins/with-thing.test.ts", "// test changed\n");
    r.write("paseo/patches/react-native-markdown-display@7.0.2.patch", "js patch v2\n");
    r.write("paseo/pnpm-lock.yaml", LOCK("54.0.33", "4.17.22"));
    const fix = r.commit("js fix");
    // markdown-display's name matches the native rule, so its patch counts as native: on the safe side.
    const after = nativeFingerprint({ appDir: r.app, commit: fix });
    expect(after.inputs.filter((x) => !x.startsWith("patch react-native-markdown"))).toEqual(
      before.inputs.filter((x) => !x.startsWith("patch react-native-markdown")),
    );
    r.write("paseo/patches/react-native-markdown-display@7.0.2.patch", "js patch v1\n");
    const fix2 = r.commit("undo patch");
    const builds = { "public-25": { commit: r.build, nativeFingerprint: before.fingerprint } };
    expect(
      checkNativeMatch({ appDir: r.app, commit: fix2, runtimeVersion: "public-25", builds }).current
        .fingerprint,
    ).toBe(before.fingerprint);
  });

  it("refuses when a native package version differs from the build's, and says which", () => {
    const r = makeRepo("native-dep");
    const build = nativeFingerprint({ appDir: r.app, commit: r.build });
    r.write("paseo/pnpm-lock.yaml", LOCK("54.0.34", "4.17.21"));
    const next = r.commit("expo bump");
    const builds = { "public-25": { commit: r.build, nativeFingerprint: build.fingerprint } };
    expect(() =>
      checkNativeMatch({ appDir: r.app, commit: next, runtimeVersion: "public-25", builds }),
    ).toThrow(/native side differs from build public-25[\s\S]*package expo 54\.0\.3[34]/);
  });

  it("refuses when a config plugin or a native patch changed", () => {
    const r = makeRepo("plugin");
    const build = nativeFingerprint({ appDir: r.app, commit: r.build });
    const builds = { "public-25": { commit: r.build, nativeFingerprint: build.fingerprint } };
    r.write("paseo/packages/app/plugins/with-thing.js", "module.exports = (c) => ({ ...c });\n");
    const plugin = r.commit("plugin");
    expect(() =>
      checkNativeMatch({ appDir: r.app, commit: plugin, runtimeVersion: "public-25", builds }),
    ).toThrow(/file plugins\/with-thing\.js/);
    r.write("paseo/packages/app/plugins/with-thing.js", "module.exports = (c) => c;\n");
    r.write("paseo/patches/expo-file-system@19.0.21.patch", "native patch v2\n");
    const patch = r.commit("patch");
    expect(() =>
      checkNativeMatch({ appDir: r.app, commit: patch, runtimeVersion: "public-25", builds }),
    ).toThrow(/patch expo-file-system@19\.0\.21\.patch/);
  });

  it("refuses a runtime with no recorded build", () => {
    const r = makeRepo("no-record");
    expect(() =>
      checkNativeMatch({ appDir: r.app, commit: r.build, runtimeVersion: "public-26", builds: {} }),
    ).toThrow(/no build recorded for runtime public-26/);
  });

  it("refuses uncommitted native changes and native packages the rule does not cover", () => {
    const r = makeRepo("dirty");
    const build = nativeFingerprint({ appDir: r.app, commit: r.build });
    const builds = { "public-25": { commit: r.build, nativeFingerprint: build.fingerprint } };
    const nm = path.join(r.root, "nm");
    mkdirSync(path.join(nm, "lodash"), { recursive: true });
    mkdirSync(path.join(nm, "expo-thing/ios"), { recursive: true });
    expect(uncoveredNativePackages(nm)).toEqual([]);
    expect(
      checkPublishable({
        appDir: r.app,
        commit: r.build,
        runtimeVersion: "public-25",
        builds,
        nodeModulesDir: nm,
      }).record.commit,
    ).toBe(r.build);
    mkdirSync(path.join(nm, "@acme/camera-kit/ios"), { recursive: true });
    expect(uncoveredNativePackages(nm)).toEqual(["@acme/camera-kit"]);
    expect(() =>
      checkPublishable({
        appDir: r.app,
        commit: r.build,
        runtimeVersion: "public-25",
        builds,
        nodeModulesDir: nm,
      }),
    ).toThrow(/outside the fingerprint rule.*@acme\/camera-kit/);
    r.write("paseo/packages/app/app.config.js", "module.exports = { changed: true };\n");
    expect(() =>
      checkPublishable({ appDir: r.app, commit: r.build, runtimeVersion: "public-25", builds }),
    ).toThrow(/uncommitted changes to native inputs/);
  });
});

describe("ota rollback to the embedded bundle", () => {
  it("is a signed manifest older than any build, replacing the update whole", () => {
    const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const out = path.join(TMP, "rollback-out");
    const target = path.join(out, "ios/public-25");
    mkdirSync(path.join(target, "assets"), { recursive: true });
    writeFileSync(path.join(target, "assets/old.hbc"), "old bundle");
    const manifest = rollbackManifest({
      runtimeVersion: "public-25",
      assetBaseUrl: "http://daemon.invalid/api/ota/assets/ios/public-25/",
    });
    publishUpdate({
      out,
      platform: "ios",
      runtimeVersion: "public-25",
      manifest,
      copies: new Map(),
      privateKeyPem: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
    });
    const bytes = readFileSync(path.join(target, "manifest.json"));
    const sig = /sig="([^"]+)"/.exec(readFileSync(path.join(target, "manifest.sig"), "utf8"))?.[1];
    expect(verify("sha256", bytes, publicKey, Buffer.from(sig ?? "", "base64"))).toBe(true);
    const parsed = JSON.parse(bytes.toString("utf8"));
    expect(parsed.runtimeVersion).toBe("public-25");
    expect(parsed.createdAt).toBe(ROLLBACK_CREATED_AT);
    // expo-updates loads a new update only when it is newer than the running one (commitTime).
    expect(Date.parse(parsed.createdAt)).toBeLessThan(Date.parse("2026-01-01T00:00:00Z"));
    expect(parsed.id).not.toBe(updateIdFor(parsed.launchAsset.hash, "public-25"));
    expect(parsed.launchAsset.url).toBe(
      "http://daemon.invalid/api/ota/assets/ios/public-25/rollback-to-embedded.js",
    );
    expect(() => readFileSync(path.join(target, "assets/old.hbc"))).toThrow();
  });
});
