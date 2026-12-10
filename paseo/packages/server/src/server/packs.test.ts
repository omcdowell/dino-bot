import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { ensurePack, hasPackage, PackUnavailableError } from "./packs.js";

describe("ensurePack", () => {
  let dir: string;
  let marker: string;
  let calls: string;

  async function packCommand(body: string): Promise<string> {
    const script = path.join(dir, "pack-cmd");
    await writeFile(script, `#!/bin/sh\necho "$@" >> "${calls}"\n${body}\n`);
    await chmod(script, 0o755);
    return script;
  }

  beforeEach(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), "paseo-packs-"));
    marker = path.join(dir, "installed");
    calls = path.join(dir, "calls");
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  test("runs `<command> pack add <name> --quiet` once for concurrent callers", async () => {
    const cmd = await packCommand(`touch "${marker}"`);
    const env = { ...process.env, PASEO_PACK_COMMAND: cmd };
    const present = () => existsSync(marker);
    await Promise.all([
      ensurePack("voice", { present, env }),
      ensurePack("voice", { present, env }),
    ]);
    expect((await readFile(calls, "utf8")).trim().split("\n")).toEqual(["pack add voice --quiet"]);
  });

  test("does nothing when the pack is already there", async () => {
    const cmd = await packCommand("exit 1");
    await ensurePack("image", { present: () => true, env: { PASEO_PACK_COMMAND: cmd } });
    expect(existsSync(calls)).toBe(false);
  });

  test("a failed download rejects with the command's last error line, and the next call tries again", async () => {
    const cmd = await packCommand('echo "download failed: offline" >&2; exit 1');
    const env = { ...process.env, PASEO_PACK_COMMAND: cmd };
    const attempt = ensurePack("compiler", { present: () => false, env });
    await expect(attempt).rejects.toBeInstanceOf(PackUnavailableError);
    await expect(attempt).rejects.toThrow("download failed: offline");
    await expect(ensurePack("compiler", { present: () => false, env })).rejects.toThrow();
    expect((await readFile(calls, "utf8")).trim().split("\n")).toHaveLength(2);
  });

  test("outside a DinoBot install (no pack command) a missing pack is an error", async () => {
    await expect(ensurePack("voice", { present: () => false, env: {} })).rejects.toThrow(
      "no pack command",
    );
  });

  test("hasPackage finds the daemon's own modules", () => {
    expect(hasPackage("zod")).toBe(true);
    expect(hasPackage("no-such-module-for-packs-test")).toBe(false);
  });

  test("a package unpacked after Node missed it is found (and then loads)", async () => {
    const modules = path.join(dir, "node_modules");
    const req = createRequire(path.join(dir, "entry.js"));
    expect(() => req.resolve("late-pack-module")).toThrow();
    expect(hasPackage("late-pack-module", [modules])).toBe(false);
    await mkdir(path.join(modules, "late-pack-module"), { recursive: true });
    await writeFile(path.join(modules, "late-pack-module", "package.json"), '{"main":"i.js"}');
    await writeFile(path.join(modules, "late-pack-module", "i.js"), "module.exports = 7;");
    expect(hasPackage("late-pack-module", [modules])).toBe(true);
  });
});
