import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
} from "node:fs";
import { userInfo } from "node:os";
import path from "node:path";

/**
 * The published old daemons some specs run against: one folder per version in old-servers/, with a
 * lock file, so every run on every machine gets the same code. Global setup fetches them once, before
 * the suite; the specs only read them. New version: a package.json like the others, then
 * `npm install --package-lock-only` in its folder.
 */
const LOCKS = path.join(__dirname, "old-servers");
const LOCK_FILES = ["package.json", "package-lock.json"];

/** What the suite exits with when it did not start (EX_TEMPFAIL): no test ran, so none failed. */
const NOT_RUN = 75;

/** Outside HOME and TMPDIR: a gate may give each run throwaway ones. */
function keptRoot(): string {
  return (
    process.env.E2E_OLD_SERVERS_DIR ||
    path.join(userInfo().homedir, ".cache", "dinobot-e2e", "old-servers")
  );
}

function keptFolder(version: string, locks: string): string {
  const hash = createHash("sha256");
  for (const file of LOCK_FILES) hash.update(readFileSync(path.join(locks, version, file)));
  const node = `node${process.versions.node.split(".")[0]}`;
  const lock = hash.digest("hex").slice(0, 16);
  return path.join(keptRoot(), [version, lock, process.platform, process.arch, node].join("-"));
}

export function oldServerDir(version: string, locks = LOCKS): string {
  const dir = path.join(keptFolder(version, locks), "node_modules", "@getpaseo", "server");
  if (!existsSync(dir))
    throw new Error(`Global setup did not fetch the old server ${version}: ${dir}`);
  return dir;
}

export function fetchOldServers(locks = LOCKS): void {
  for (const version of readdirSync(locks)) {
    const kept = keptFolder(version, locks);
    if (existsSync(kept)) continue;
    try {
      install(path.join(locks, version), version, kept);
    } catch (error) {
      console.error(
        `NOT RUN: the old server ${version} could not be fetched (npm's message is above): ${String(error)}`,
      );
      process.exit(NOT_RUN);
    }
  }
}

/** Under a name of its own until it is complete: a stopped install or a second run is never seen. */
function install(lock: string, version: string, kept: string): void {
  const npmCli = process.env.npm_execpath;
  if (!npmCli || path.basename(npmCli).toLowerCase() !== "npm-cli.js") {
    throw new Error("npm_execpath is not npm's: start the suite with `npm run test:e2e` or npx");
  }
  mkdirSync(keptRoot(), { recursive: true });
  const partial = mkdtempSync(path.join(keptRoot(), `.partial-${version}-`));
  try {
    for (const file of LOCK_FILES) {
      cpSync(path.join(lock, file), path.join(partial, file));
    }
    console.log(`[e2e] Fetching the old server ${version} into ${kept}`);
    npmCi(npmCli, partial);
    renameIntoPlace(partial, kept);
  } finally {
    rmSync(partial, { recursive: true, force: true });
  }
}

/**
 * npm gives up the whole install when one download is cut half way: it only tries again before the
 * answer begins. Its cache outlives the run, and npm takes from it only what matches the lock file,
 * so the install goes on from there for as long as that brings packages. Two times nothing: the
 * registry is not there. npm's debug logs are in the cache folder too.
 */
function npmCi(npmCli: string, cwd: string): void {
  const cache = path.join(keptRoot(), ".npm-cache");
  // The optional packages are the Claude binary (over 300 MB) and the speech libraries. These
  // daemons run the mock provider with speech off, so neither is ever loaded.
  const flags = ["--no-audit", "--no-fund", "--omit=optional"];
  const network = ["--prefer-offline", "--fetch-retries=0", "--fetch-timeout=30000"];
  let stored = cachedFiles(cache);
  for (let nothingNew = 0; ; ) {
    const npm = spawnSync(
      process.execPath,
      [npmCli, "ci", ...flags, ...network, `--cache=${cache}`],
      { cwd, stdio: ["ignore", "inherit", "inherit"] },
    );
    if (npm.error) throw npm.error;
    if (npm.status === 0) return;
    const now = cachedFiles(cache);
    nothingNew = now > stored ? 0 : nothingNew + 1;
    stored = now;
    if (npm.signal || nothingNew === 2) {
      throw new Error(`npm ci ended with ${npm.status ?? npm.signal}`);
    }
    console.log("[e2e] npm ci ended early; going on with the packages it has");
  }
}

function cachedFiles(cache: string): number {
  const content = path.join(cache, "_cacache", "content-v2");
  if (!existsSync(content)) return 0;
  return readdirSync(content, { recursive: true, withFileTypes: true }).filter((entry) =>
    entry.isFile(),
  ).length;
}

function renameIntoPlace(partial: string, kept: string): void {
  try {
    renameSync(partial, kept);
  } catch (error) {
    // Another run was first; its folder is from the same lock.
    if (!existsSync(kept)) throw error;
  }
}

/**
 * From here on npm finds no registry, in this process and all it starts: a test that needs the
 * internet fails at once. A test with a registry of its own (npm-registry.mts) sets its own userconfig.
 */
export function blockNpmRegistry(): void {
  for (const name of Object.keys(process.env)) {
    if (/^npm_config_(registry|userconfig)$/i.test(name)) delete process.env[name];
  }
  process.env.npm_config_userconfig = path.join(__dirname, "no-registry.npmrc");
}
