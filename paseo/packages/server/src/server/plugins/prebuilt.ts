import { createHash } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import type { PluginBundles } from "./isolated-compiler.js";

/**
 * Prebuilt plugin bundles: the output of the plugin compiler written next to the plugin, so the
 * daemon loads plain JS at start instead of running esbuild and the TypeScript import checks.
 *
 *   <plugin>/dist/paseo-plugin.build.json   { format, server, client, inputs: { <rel path>: sha256 } }
 *   <plugin>/dist/server.js, client.js      the bundles, exactly as the compiler returns them
 *
 * `inputs` lists every source file the bundles were built from (plugin files and the local
 * packages they bundle, relative to the plugin folder). A listed file that is present with other
 * contents makes the build stale, and the daemon compiles from source as before. A listed file
 * that is missing is fine: an install may ship the bundles without their sources.
 */
export const PREBUILT_DIRECTORY = "dist";
export const PREBUILT_MANIFEST = "paseo-plugin.build.json";
export const PREBUILT_FORMAT = 1;

export interface PrebuiltManifest {
  format: typeof PREBUILT_FORMAT;
  server: string | null;
  client: string | null;
  inputs: Record<string, string>;
}

export type PrebuiltRead =
  | { kind: "none" }
  | { kind: "stale"; reason: string }
  | { kind: "ready"; bundles: PluginBundles; inputs: number };

function sha256(data: Buffer | string): string {
  return createHash("sha256").update(data).digest("hex");
}

function isManifest(value: unknown): value is PrebuiltManifest {
  if (!value || typeof value !== "object") return false;
  const record = value as Record<string, unknown>;
  const file = (entry: unknown) => entry === null || typeof entry === "string";
  return (
    record.format === PREBUILT_FORMAT &&
    file(record.server) &&
    file(record.client) &&
    !!record.inputs &&
    typeof record.inputs === "object" &&
    Object.values(record.inputs as object).every((hash) => typeof hash === "string")
  );
}

/** The prebuilt bundles of a plugin folder, if it has a build that matches its sources. */
export async function readPrebuilt(directory: string): Promise<PrebuiltRead> {
  const buildDirectory = path.join(directory, PREBUILT_DIRECTORY);
  let raw: string;
  try {
    raw = await readFile(path.join(buildDirectory, PREBUILT_MANIFEST), "utf8");
  } catch {
    return { kind: "none" };
  }
  let manifest: unknown;
  try {
    manifest = JSON.parse(raw);
  } catch {
    return { kind: "stale", reason: `${PREBUILT_MANIFEST} is not JSON` };
  }
  if (!isManifest(manifest)) {
    return { kind: "stale", reason: `${PREBUILT_MANIFEST} has an unknown format` };
  }
  const changed = await firstChangedInput(directory, manifest.inputs);
  if (changed) return { kind: "stale", reason: `${changed} changed since the build` };
  const load = async (file: string | null) =>
    file === null ? null : readFile(path.join(buildDirectory, path.basename(file)), "utf8");
  try {
    const [serverBundle, clientBundle] = await Promise.all([
      load(manifest.server),
      load(manifest.client),
    ]);
    return {
      kind: "ready",
      bundles: { serverBundle, clientBundle },
      inputs: Object.keys(manifest.inputs).length,
    };
  } catch (error) {
    return { kind: "stale", reason: `a bundle is missing (${(error as Error).message})` };
  }
}

async function firstChangedInput(
  directory: string,
  inputs: Record<string, string>,
): Promise<string | null> {
  const entries = Object.entries(inputs);
  const results = await Promise.all(
    entries.map(async ([relative, hash]) => {
      try {
        return sha256(await readFile(path.resolve(directory, relative))) === hash ? null : relative;
      } catch {
        return null;
      }
    }),
  );
  return results.find((entry) => entry !== null) ?? null;
}

/** Writes a plugin's bundles and the hashes of their sources (atomically per file). */
export async function writePrebuilt(input: {
  directory: string;
  bundles: PluginBundles;
  inputFiles: readonly string[];
}): Promise<PrebuiltManifest> {
  const directory = path.resolve(input.directory);
  const buildDirectory = path.join(directory, PREBUILT_DIRECTORY);
  await mkdir(buildDirectory, { recursive: true });
  const inputs: Record<string, string> = {};
  for (const file of [...new Set(input.inputFiles)].sort()) {
    const relative = path.relative(directory, path.resolve(file)).split(path.sep).join("/");
    inputs[relative] = sha256(await readFile(file));
  }
  const manifest: PrebuiltManifest = {
    format: PREBUILT_FORMAT,
    server: input.bundles.serverBundle === null ? null : "server.js",
    client: input.bundles.clientBundle === null ? null : "client.js",
    inputs,
  };
  const put = async (name: string, contents: string) => {
    const target = path.join(buildDirectory, name);
    await writeFile(`${target}.tmp`, contents);
    await rename(`${target}.tmp`, target);
  };
  if (input.bundles.serverBundle !== null) await put("server.js", input.bundles.serverBundle);
  if (input.bundles.clientBundle !== null) await put("client.js", input.bundles.clientBundle);
  await put(PREBUILT_MANIFEST, `${JSON.stringify(manifest, null, 2)}\n`);
  return manifest;
}
