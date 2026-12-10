#!/usr/bin/env node
// Compiles a bundled plugin once at build time (R2): node build/prebuild-plugin.mjs <daemonDir> <pluginDir>
//
// Writes <plugin>/dist/paseo-plugin.build.json and its bundles with the daemon's own prebuild
// (packages/server/src/server/plugins/prebuild-cli.ts), so a release starts the bots plugin without
// TypeScript or esbuild: those ship in the compiler pack (lib/packs.json), fetched only for a
// plugin with no fresh build. Uses <daemonDir>'s compiler (the build host's copy of the daemon that
// ships: cross builds cannot run the target's esbuild, and the bundles are the same JS everywhere).
import { existsSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const [daemonDir, pluginDir] = process.argv.slice(2);
if (!daemonDir || !pluginDir) {
  console.error("usage: prebuild-plugin.mjs <daemonDir> <pluginDir>");
  process.exit(2);
}
const plugins = join(daemonDir, "node_modules", "@getpaseo", "server", "dist", "server", "server", "plugins");
if (!existsSync(join(plugins, "prebuild-cli.js"))) {
  console.error(`${daemonDir} has no plugins/prebuild-cli.js: a daemon from before prebuilt plugins (build the server from this repo)`);
  process.exit(1);
}
const { prebuildPlugin } = await import(pathToFileURL(join(plugins, "prebuild-cli.js")).href);
const { readPrebuilt, PREBUILT_DIRECTORY, PREBUILT_MANIFEST } = await import(pathToFileURL(join(plugins, "prebuilt.js")).href);
const { inputs, ms } = await prebuildPlugin(pluginDir);
// Read back the way the daemon will: a build that is not "ready" here is a build bug.
const read = await readPrebuilt(pluginDir);
if (read.kind !== "ready") {
  console.error(`the prebuilt bundles do not read back: ${read.kind}${read.reason ? ` (${read.reason})` : ""}`);
  process.exit(1);
}
const kb = (s) => (s === null ? "-" : `${Math.round(Buffer.byteLength(s) / 1024)} KB`);
console.log(
  `prebuilt ${pluginDir} -> ${PREBUILT_DIRECTORY}/${PREBUILT_MANIFEST} (${inputs} inputs; client ${kb(read.bundles.clientBundle)}, server ${kb(read.bundles.serverBundle)}, ${Math.round(ms)} ms)`,
);
