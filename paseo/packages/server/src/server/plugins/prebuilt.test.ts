import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { readPrebuilt, writePrebuilt } from "./prebuilt.js";

const root = mkdtempSync(path.join(tmpdir(), "paseo-plugin-prebuilt-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

function pluginFolder(name: string): string {
  const directory = path.join(root, name);
  mkdirSync(path.join(directory, "lib"), { recursive: true });
  writeFileSync(path.join(directory, "index.server.ts"), "export default () => () => {};\n");
  writeFileSync(path.join(directory, "lib", "util.ts"), "export const x = 1;\n");
  return directory;
}

const bundles = { serverBundle: "module.exports = {};", clientBundle: null };

describe("prebuilt plugin bundles", () => {
  it("reads back a build whose sources are unchanged", async () => {
    const directory = pluginFolder("fresh");
    expect(await readPrebuilt(directory)).toEqual({ kind: "none" });
    const manifest = await writePrebuilt({
      directory,
      bundles,
      inputFiles: [path.join(directory, "index.server.ts"), path.join(directory, "lib", "util.ts")],
    });
    expect(Object.keys(manifest.inputs)).toEqual(["index.server.ts", "lib/util.ts"]);
    expect(await readPrebuilt(directory)).toEqual({ kind: "ready", bundles, inputs: 2 });
  });

  it("is stale once a source changes, and fine when a source is not shipped", async () => {
    const directory = pluginFolder("stale");
    await writePrebuilt({
      directory,
      bundles,
      inputFiles: [path.join(directory, "index.server.ts"), path.join(directory, "lib", "util.ts")],
    });
    rmSync(path.join(directory, "index.server.ts"));
    expect((await readPrebuilt(directory)).kind).toBe("ready");
    writeFileSync(path.join(directory, "lib", "util.ts"), "export const x = 2;\n");
    expect(await readPrebuilt(directory)).toEqual({
      kind: "stale",
      reason: "lib/util.ts changed since the build",
    });
  });
});
