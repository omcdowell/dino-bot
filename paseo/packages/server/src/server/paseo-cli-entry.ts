import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const CLI_PACKAGE = "@getpaseo/cli";
const CLI_BIN_ENTRY = `${CLI_PACKAGE}/bin/paseo`;

/**
 * This install's `bin/paseo` (the @getpaseo/cli entry), or null when there is none. Used for the
 * terminals' PATH and PASEO_HOOK_CLI (terminal/terminal.ts) and for the sudo asker's trusted CLI
 * (sudo/sudo-asker.ts). Three layouts, tried in order:
 *
 * 1. @getpaseo/cli resolvable as a package from here (an npm-workspace checkout, which links every
 *    workspace package into the root node_modules; the desktop app's bundled node_modules).
 * 2. The DinoBot bundle and a global `npm i -g @getpaseo/cli`: the CLI package is the root and the
 *    server sits in its node_modules, so the CLI is an ancestor folder, not a dependency.
 * 3. A pnpm workspace checkout (node-linker=hoisted links a workspace package only where it is
 *    declared, and the server does not depend on the CLI): the workspace root's packages/cli.
 *
 * Returns the path as found (callers realpath it if they need to).
 */
export function resolvePaseoCliEntry(fromUrl: string = import.meta.url): string | null {
  try {
    return createRequire(fromUrl).resolve(CLI_BIN_ENTRY);
  } catch {
    // not a dependency from here: look for the bundle root or the workspace root
  }
  let dir = dirname(fileURLToPath(fromUrl));
  for (;;) {
    const entry = cliEntryIn(dir) ?? cliEntryIn(join(dir, "packages", "cli"));
    if (entry) return entry;
    const parent = dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

/** `<dir>/bin/paseo` when <dir> is the @getpaseo/cli package. */
function cliEntryIn(dir: string): string | null {
  const manifest = join(dir, "package.json");
  const entry = join(dir, "bin", "paseo");
  if (!existsSync(manifest) || !existsSync(entry)) return null;
  try {
    const name = (JSON.parse(readFileSync(manifest, "utf8")) as { name?: unknown }).name;
    return name === CLI_PACKAGE ? entry : null;
  } catch {
    return null; // unreadable manifest: not this folder
  }
}
