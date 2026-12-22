import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { resolvePaseoCliEntry } from "./paseo-cli-entry.js";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tree(files: Record<string, string>): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "paseo-cli-entry-")));
  dirs.push(root);
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(join(root, path, ".."), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  return root;
}

const cliManifest = JSON.stringify({ name: "@getpaseo/cli", bin: { paseo: "bin/paseo" } });
const serverManifest = JSON.stringify({ name: "@getpaseo/server", type: "module" });
const fromFile = (root: string, path: string) => pathToFileURL(join(root, path)).href;

describe("resolvePaseoCliEntry", () => {
  it("finds the bundle root: the CLI package with the server in its node_modules", () => {
    const root = tree({
      "daemon/package.json": cliManifest,
      "daemon/bin/paseo": "",
      "daemon/node_modules/@getpaseo/server/package.json": serverManifest,
      "daemon/node_modules/@getpaseo/server/dist/server/x.js": "",
    });
    expect(
      resolvePaseoCliEntry(fromFile(root, "daemon/node_modules/@getpaseo/server/dist/server/x.js")),
    ).toBe(join(root, "daemon/bin/paseo"));
  });

  it("finds packages/cli in a workspace checkout where the server does not depend on it", () => {
    const root = tree({
      "paseo/package.json": JSON.stringify({ name: "paseo", private: true }),
      "paseo/packages/cli/package.json": cliManifest,
      "paseo/packages/cli/bin/paseo": "",
      "paseo/packages/server/package.json": serverManifest,
      "paseo/packages/server/src/server/x.ts": "",
    });
    expect(resolvePaseoCliEntry(fromFile(root, "paseo/packages/server/src/server/x.ts"))).toBe(
      join(root, "paseo/packages/cli/bin/paseo"),
    );
  });

  it("finds the CLI as a package when node_modules links it", () => {
    const root = tree({
      "app/node_modules/@getpaseo/cli/package.json": cliManifest,
      "app/node_modules/@getpaseo/cli/bin/paseo": "",
      "app/src/x.js": "",
    });
    expect(resolvePaseoCliEntry(fromFile(root, "app/src/x.js"))).toBe(
      join(root, "app/node_modules/@getpaseo/cli/bin/paseo"),
    );
  });

  it("is null when no folder is the CLI (another package named bin/paseo does not count)", () => {
    const root = tree({
      "other/package.json": JSON.stringify({ name: "not-paseo" }),
      "other/bin/paseo": "",
      "other/packages/cli/package.json": JSON.stringify({ name: "@someone/cli" }),
      "other/packages/cli/bin/paseo": "",
      "other/src/x.js": "",
    });
    expect(resolvePaseoCliEntry(fromFile(root, "other/src/x.js"))).toBeNull();
  });
});
