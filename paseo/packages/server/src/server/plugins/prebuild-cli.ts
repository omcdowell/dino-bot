import path from "node:path";
import { fileURLToPath } from "node:url";
import { compilePlugin } from "./compiler.js";
import { readPluginManifest } from "./manifest.js";
import { PREBUILT_DIRECTORY, PREBUILT_MANIFEST, writePrebuilt } from "./prebuilt.js";

const ENTRY_NAMES = {
  client: ["index.client.ts", "index.client.tsx"],
  server: ["index.server.ts", "index.server.tsx"],
} as const;

async function findEntry(directory: string, names: readonly string[]): Promise<string | null> {
  const { stat } = await import("node:fs/promises");
  for (const name of names) {
    const file = path.join(directory, name);
    if ((await stat(file).catch(() => null))?.isFile()) return file;
  }
  return null;
}

/**
 * Compiles a plugin with the daemon's own compiler and writes the bundles beside it
 * (`<plugin>/dist/`, prebuilt.ts), so the daemon loads them without compiling. Build and CI step:
 *
 *   node <server>/dist/server/server/plugins/prebuild-cli.js <plugin folder>
 */
export async function prebuildPlugin(directory: string): Promise<{ inputs: number; ms: number }> {
  const started = performance.now();
  const resolved = path.resolve(directory);
  await readPluginManifest(resolved);
  const [client, server] = await Promise.all([
    findEntry(resolved, ENTRY_NAMES.client),
    findEntry(resolved, ENTRY_NAMES.server),
  ]);
  if (!client && !server) throw new Error(`No plugin entry points in ${resolved}`);
  const compiled = await compilePlugin({ client, server });
  const manifest = await writePrebuilt({
    directory: resolved,
    bundles: { clientBundle: compiled.clientBundle, serverBundle: compiled.serverBundle },
    inputFiles: compiled.inputFiles,
  });
  return { inputs: Object.keys(manifest.inputs).length, ms: performance.now() - started };
}

async function main(argv: string[]): Promise<number> {
  const directories = argv.slice(2);
  if (directories.length === 0) {
    process.stderr.write("usage: prebuild-cli <plugin folder>...\n");
    return 2;
  }
  for (const directory of directories) {
    const result = await prebuildPlugin(directory);
    process.stdout.write(
      `prebuilt ${directory} -> ${PREBUILT_DIRECTORY}/${PREBUILT_MANIFEST} (${result.inputs} inputs, ${Math.round(result.ms)} ms)\n`,
    );
  }
  return 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    process.exitCode = await main(process.argv);
  } catch (error) {
    process.stderr.write(`prebuild failed: ${error instanceof Error ? error.message : error}\n`);
    process.exitCode = 1;
  }
}
