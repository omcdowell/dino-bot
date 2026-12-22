#!/usr/bin/env node
/**
 * The native fingerprint of one commit of the phone app (OTA safety check, OL1).
 *
 * An over-the-air update replaces only the JS. It is safe only on a binary whose native side is the
 * same as the one the JS was written against. runtimeVersion (flavour + iOS build number) names the
 * binary; this names its native inputs, so the publisher can refuse JS from a commit whose native
 * side differs from the commit the build was made from (ota-builds.json records that commit and
 * its fingerprint; ota-publish.mjs compares).
 *
 * Read from git objects only, so it works for any commit (the build's, years later) without a
 * checkout or node_modules. Inputs:
 *   - the app's native files: app.config.js and the files it requires for native settings, config
 *     plugins, local native modules, widget targets, the OTA certificate, ios/ and android/ if any;
 *   - the resolved version of every native package in pnpm-lock.yaml (isNativePackage);
 *   - the patches of native packages (patches/).
 * Deliberately on the safe side: a change to a plugin's comment refuses a publish. That costs a
 * TestFlight build at worst; the other mistake costs a phone that will not start.
 *
 *   node scripts/ota-native-fingerprint.mjs [--commit <ref>]          prints the fingerprint
 *   node scripts/ota-native-fingerprint.mjs --diff <refA> <refB>      lists the native inputs that differ
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";

/** App files and folders (relative to packages/app) whose content is native. */
export const NATIVE_APP_PATHS = [
  "app.config.js",
  "ota-config.js",
  "release-flavour.js",
  "dinobot-version.js",
  "native-release-version.js",
  "certs",
  "plugins",
  "modules",
  "targets",
  "scripts/apply-flavour.mjs",
  "ios",
  "android",
];

/** Files under NATIVE_APP_PATHS that never reach the binary. */
const NOT_NATIVE = /(\.test\.[cm]?[jt]sx?|README\.md|\.gitignore)$/;

// Packages that ship native code: Expo modules, React Native and its libraries. Checked against the
// installed tree at publish time (uncoveredNativePackages), so a native package outside this rule
// refuses the publish instead of slipping past the fingerprint.
const NATIVE_NAME = /(^|[/@-])(expo|react-native)([-/]|$)|^@react-native|^@expo\//;
const NATIVE_EXTRA = new Set(["@bacons/apple-targets"]);

export function isNativePackage(name) {
  return NATIVE_NAME.test(name) || NATIVE_EXTRA.has(name);
}

function git(cwd, args) {
  return execFileSync("git", args, { cwd, encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
}

/** The git root and the app's path inside it ("paseo/packages/app"). */
export function locateApp(appDir) {
  const root = git(appDir, ["rev-parse", "--show-toplevel"]).trim();
  const prefix = path.relative(root, path.resolve(appDir)).split(path.sep).join("/");
  return { root, prefix, workspace: path.posix.dirname(path.posix.dirname(prefix)) };
}

/** `name@version` entries of pnpm-lock.yaml's packages: section. */
export function lockPackages(lockText) {
  const out = [];
  let inPackages = false;
  for (const line of lockText.split("\n")) {
    if (/^\S/.test(line)) {
      inPackages = line.startsWith("packages:");
      continue;
    }
    if (!inPackages) continue;
    const m = /^ {2}'?([^\s']+?)'?:\s*$/.exec(line);
    if (!m) continue;
    const key = m[1];
    const at = key.lastIndexOf("@");
    if (at <= 0) continue;
    out.push({ name: key.slice(0, at), version: key.slice(at + 1) });
  }
  return out;
}

/** "@scope__name@1.2.3.patch" -> "@scope/name" */
export function patchPackageName(file) {
  const base = path.posix.basename(file).replace(/\.patch$/, "");
  const at = base.lastIndexOf("@");
  return (at > 0 ? base.slice(0, at) : base).replace("__", "/");
}

/**
 * The native inputs of `commit` as sorted "kind path-or-name value" lines, and their sha256.
 * @param {{ appDir: string, commit?: string }} input
 */
export function nativeFingerprint({ appDir, commit = "HEAD" }) {
  const { root, prefix, workspace } = locateApp(appDir);
  const sha = git(root, ["rev-parse", "--verify", `${commit}^{commit}`]).trim();
  /** @type {string[]} */
  const inputs = [];
  const tree = git(root, [
    "ls-tree",
    "-r",
    sha,
    "--",
    ...NATIVE_APP_PATHS.map((p) => `${prefix}/${p}`),
  ]);
  for (const line of tree.split("\n")) {
    const m = /^\d+ blob ([0-9a-f]+)\t(.+)$/.exec(line);
    if (!m || NOT_NATIVE.test(m[2])) continue;
    inputs.push(`file ${m[2].slice(prefix.length + 1)} ${m[1]}`);
  }
  const patches = git(root, ["ls-tree", "-r", sha, "--", `${workspace}/patches`]);
  for (const line of patches.split("\n")) {
    const m = /^\d+ blob ([0-9a-f]+)\t(.+\.patch)$/.exec(line);
    if (m && isNativePackage(patchPackageName(m[2]))) {
      inputs.push(`patch ${path.posix.basename(m[2])} ${m[1]}`);
    }
  }
  const lock = git(root, ["show", `${sha}:${workspace}/pnpm-lock.yaml`]);
  const seen = new Set();
  for (const { name, version } of lockPackages(lock)) {
    if (!isNativePackage(name)) continue;
    const entry = `package ${name} ${version}`;
    if (!seen.has(entry)) seen.add(entry);
  }
  inputs.push(...seen);
  inputs.sort();
  const fingerprint = createHash("sha256").update(inputs.join("\n")).digest("hex");
  return { commit: sha, fingerprint, inputs };
}

/** Lines in one input list and not the other: what makes two native sides differ. */
export function diffInputs(a, b) {
  const setA = new Set(a);
  const setB = new Set(b);
  return [
    ...a.filter((x) => !setB.has(x)).map((x) => `- ${x}`),
    ...b.filter((x) => !setA.has(x)).map((x) => `+ ${x}`),
  ];
}

/** Uncommitted changes to native inputs: the fingerprint of HEAD would not describe the tree. */
export function dirtyNativeInputs(appDir) {
  const { root, prefix, workspace } = locateApp(appDir);
  const out = git(root, [
    "status",
    "--porcelain",
    "--",
    ...NATIVE_APP_PATHS.map((p) => `${prefix}/${p}`),
    `${workspace}/patches`,
    `${workspace}/pnpm-lock.yaml`,
  ]);
  return out.split("\n").filter(Boolean);
}

/**
 * Installed packages with native code (podspec, ios/, android/, expo-module.config.json) that
 * isNativePackage does not cover. Not empty means the fingerprint's rule needs widening.
 */
export function uncoveredNativePackages(nodeModulesDir) {
  if (!existsSync(nodeModulesDir)) return [];
  const names = [];
  for (const entry of readdirSync(nodeModulesDir)) {
    if (entry.startsWith(".")) continue;
    if (entry.startsWith("@")) {
      for (const sub of readdirSync(path.join(nodeModulesDir, entry)))
        names.push(`${entry}/${sub}`);
    } else {
      names.push(entry);
    }
  }
  return names.filter((name) => {
    if (isNativePackage(name)) return false;
    const dir = path.join(nodeModulesDir, name);
    try {
      if (!statSync(dir).isDirectory()) return false;
      const files = readdirSync(dir);
      return (
        files.some((f) => f.endsWith(".podspec")) ||
        files.includes("ios") ||
        files.includes("android") ||
        files.includes("expo-module.config.json")
      );
    } catch {
      return false;
    }
  });
}

/**
 * Refuse unless `commit`'s native side equals the recorded build's for this runtime.
 * @param {{ appDir: string, commit: string, runtimeVersion: string, builds: Record<string, any> }} input
 * @returns the build record, for the caller's log line
 */
export function checkNativeMatch({ appDir, commit, runtimeVersion, builds }) {
  const record = builds?.[runtimeVersion];
  if (!record?.commit || !record?.nativeFingerprint) {
    throw new Error(
      `no build recorded for runtime ${runtimeVersion} in ota-builds.json: record the commit the build was made from (and its fingerprint) before publishing to it`,
    );
  }
  const current = nativeFingerprint({ appDir, commit });
  if (current.fingerprint === record.nativeFingerprint) return { record, current };
  let detail = "";
  try {
    detail = diffInputs(nativeFingerprint({ appDir, commit: record.commit }).inputs, current.inputs)
      .slice(0, 20)
      .join("\n  ");
  } catch {
    detail = `(the build's commit ${record.commit} is not in this clone; fetch it to see the difference)`;
  }
  throw new Error(
    `native side differs from build ${runtimeVersion} (made from ${record.commit.slice(0, 10)}): ` +
      `this JS needs a new native build, not an OTA update.\n  ${detail}`,
  );
}

function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      commit: { type: "string", default: "HEAD" },
      diff: { type: "boolean", default: false },
      "app-dir": { type: "string" },
    },
  });
  const appDir = values["app-dir"] ?? path.resolve(import.meta.dirname, "..");
  if (values.diff) {
    const [a, b] = positionals;
    if (!a || !b) throw new Error("--diff needs two commits");
    const lines = diffInputs(
      nativeFingerprint({ appDir, commit: a }).inputs,
      nativeFingerprint({ appDir, commit: b }).inputs,
    );
    process.stdout.write(lines.length ? `${lines.join("\n")}\n` : "native side identical\n");
    return;
  }
  const { commit, fingerprint, inputs } = nativeFingerprint({ appDir, commit: values.commit });
  process.stdout.write(`${commit} ${fingerprint} (${inputs.length} inputs)\n`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === import.meta.filename) {
  main();
}
