/**
 * The Claude Agent SDK (@anthropic-ai/claude-agent-sdk) for the SDK runtime (sdk-runtime.ts).
 *
 * The SDK is proprietary (Anthropic PBC, "All rights reserved"), so the DinoBot download does not carry it (owner
 * decision, 27 Oct: not redistributed, JS or binary). It is fetched from the npm registry on the user's own computer,
 * the version this plugin was built against (CLAUDE_SDK_VERSION, the same as package.json's devDependency; a test keeps
 * them equal), checked against npm's sha512 integrity, and unpacked into $DINOBOT_HOME/claude-agent-sdk/<version>/.
 * Only the JS package: its optional native Claude Code binary is never fetched, the bot runs the `claude` the TUI runs
 * (DINOBOT_CLAUDE_BIN, findClaude). sdk.mjs imports Node built-ins only, so it needs no node_modules of its own.
 *
 * A source checkout uses the plugin's own node_modules copy (its pnpm install) when it is that version.
 */
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { configuredPluginDir } from "../plugin-dir";
import type { ClaudeSdk } from "./sdk-types";

export const CLAUDE_SDK_PACKAGE = "@anthropic-ai/claude-agent-sdk";
export const CLAUDE_SDK_VERSION = "0.3.334";
export type { ClaudeSdk };

/** Where a fetched SDK goes: $DINOBOT_HOME/claude-agent-sdk/<version> (default ~/.dinobot). */
export function sdkHome(env: NodeJS.ProcessEnv = process.env, version = CLAUDE_SDK_VERSION): string {
  return join(env.DINOBOT_HOME ?? join(env.HOME || homedir(), ".dinobot"), "claude-agent-sdk", version);
}

const versionAt = (dir: string): string | null => {
  try {
    const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as { name?: unknown; version?: unknown };
    return pkg.name === CLAUDE_SDK_PACKAGE && typeof pkg.version === "string" && existsSync(join(dir, "sdk.mjs")) ? pkg.version : null;
  } catch {
    return null;
  }
};

/** The SDK folder to load: DINOBOT_CLAUDE_SDK_DIR, a source checkout's node_modules copy, or the fetched one; null when none is there. */
export function findSdk(env: NodeJS.ProcessEnv = process.env, version = CLAUDE_SDK_VERSION): string | null {
  if (env.DINOBOT_CLAUDE_SDK_DIR) return versionAt(env.DINOBOT_CLAUDE_SDK_DIR) ? env.DINOBOT_CLAUDE_SDK_DIR : null;
  const plugin = configuredPluginDir(env);
  const candidates = [...(plugin ? [join(plugin, "node_modules", "@anthropic-ai", "claude-agent-sdk")] : []), sdkHome(env, version)];
  return candidates.find((d) => versionAt(d) === version) ?? null;
}

type Fetch = (url: string) => Promise<{ ok: boolean; status: number; json(): Promise<unknown>; arrayBuffer(): Promise<ArrayBuffer> }>;

function untar(file: string, dir: string): Promise<void> {
  return new Promise((resolve, reject) =>
    execFile("tar", ["-xzf", file, "-C", dir, "--strip-components=1"], { timeout: 120_000 }, (error, _out, stderr) =>
      error ? reject(new Error(`unpack failed: ${String(stderr).trim() || error.message}`)) : resolve(),
    ),
  );
}

/**
 * Fetches the SDK from the npm registry (DINOBOT_NPM_REGISTRY, default registry.npmjs.org) into sdkHome, checked
 * against the registry's sha512 integrity; nothing is changed when it does not match. -> the folder.
 */
export async function fetchSdk(env: NodeJS.ProcessEnv = process.env, opts: { version?: string; fetch?: Fetch } = {}): Promise<string> {
  const version = opts.version ?? CLAUDE_SDK_VERSION;
  const get = opts.fetch ?? (globalThis.fetch as unknown as Fetch);
  const registry = (env.DINOBOT_NPM_REGISTRY || "https://registry.npmjs.org").replace(/\/+$/, "");
  const meta = await get(`${registry}/${CLAUDE_SDK_PACKAGE.replace("/", "%2f")}/${version}`);
  if (!meta.ok) throw new Error(`npm registry: HTTP ${meta.status} for ${CLAUDE_SDK_PACKAGE}@${version}`);
  const dist = ((await meta.json()) as { dist?: { tarball?: unknown; integrity?: unknown } }).dist;
  const integrity = typeof dist?.integrity === "string" ? dist.integrity : "";
  const [algo, want] = [integrity.slice(0, integrity.indexOf("-")), integrity.slice(integrity.indexOf("-") + 1)];
  if (typeof dist?.tarball !== "string" || algo !== "sha512" || !want) throw new Error(`npm registry: no tarball or sha512 integrity for ${CLAUDE_SDK_PACKAGE}@${version}`);
  const res = await get(dist.tarball);
  if (!res.ok) throw new Error(`download failed: HTTP ${res.status}`);
  const data = Buffer.from(await res.arrayBuffer());
  if (createHash("sha512").update(data).digest("base64") !== want) throw new Error("the download does not match npm's integrity hash; nothing was changed");
  const dir = sdkHome(env, version);
  const tmp = `${dir}.${process.pid}.tmp`;
  rmSync(tmp, { recursive: true, force: true });
  mkdirSync(tmp, { recursive: true });
  try {
    writeFileSync(`${tmp}.tgz`, data);
    await untar(`${tmp}.tgz`, tmp);
    if (versionAt(tmp) !== version) throw new Error(`the package fetched is not ${CLAUDE_SDK_PACKAGE}@${version}`);
    rmSync(dir, { recursive: true, force: true });
    renameSync(tmp, dir);
  } finally {
    rmSync(`${tmp}.tgz`, { force: true });
    rmSync(tmp, { recursive: true, force: true });
  }
  return dir;
}

let loading: { key: string; sdk: Promise<ClaudeSdk> } | null = null;

/** The SDK module: found (findSdk) or fetched once (fetchSdk), then imported. A failed fetch is tried again on the next call. */
export function loadSdk(env: NodeJS.ProcessEnv = process.env, note: (text: string) => void = () => {}): Promise<ClaudeSdk> {
  const key = `${env.DINOBOT_CLAUDE_SDK_DIR ?? ""}|${sdkHome(env)}`;
  if (loading?.key === key) return loading.sdk;
  const sdk = (async () => {
    let dir = findSdk(env);
    if (!dir) {
      note(`fetching ${CLAUDE_SDK_PACKAGE}@${CLAUDE_SDK_VERSION} from npm (not shipped with DinoBot; Anthropic's terms apply)`);
      dir = await fetchSdk(env);
    }
    return (await import(pathToFileURL(join(dir, "sdk.mjs")).href)) as ClaudeSdk;
  })();
  loading = { key, sdk };
  sdk.catch(() => {
    if (loading?.sdk === sdk) loading = null;
  });
  return sdk;
}
