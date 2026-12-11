/**
 * Compiles the bots plugin with Paseo's real plugin compiler (paseo/packages/server/src/server/plugins/compiler.ts),
 * the same code the daemon runs when it loads the plugin. tsx runs modules the host refuses, so the rest of this suite
 * passed on both 18 Nov load failures (an optchat type import that reached pi's type graph, and a server module that
 * imported ../../bot-dm/). If this test fails, the plugin will not load at daemon start.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { compilePlugin } from "../../../paseo/packages/server/src/server/plugins/compiler.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const TMP = join(ROOT, ".test-tmp-plugin-compile");

/** Hermes's own compiler, shipped with the react-native this plugin builds against. */
function hermesc(): string {
  const dir = { linux: "linux64-bin", darwin: "osx-bin", win32: "win64-bin" }[process.platform as string];
  assert.ok(dir, `no hermesc for ${process.platform}`);
  return join(ROOT, "node_modules", "react-native", "sdks", "hermesc", dir, process.platform === "win32" ? "hermesc.exe" : "hermesc");
}

test("Paseo's plugin compiler builds the bots plugin (client and server bundles)", async () => {
  const out = await compilePlugin({
    client: join(ROOT, "index.client.tsx"),
    server: join(ROOT, "index.server.ts"),
  });
  assert.ok((out.serverBundle?.length ?? 0) > 10_000, "server bundle is empty");
  assert.ok((out.clientBundle?.length ?? 0) > 10_000, "client bundle is empty");
});

// Regression (10 Dec, group chat blank on the phone): the group composer's swipe controller was an
// ES class. Metro lowers classes for app code, but plugin client bundles skip Metro and the phone's
// Hermes evaluates them from source, without class support: the composer threw "Cannot read
// property 'prototype' of undefined" on its first render, and the group screen went blank. Node
// and web run the same bundle fine, so only Hermes's compiler catches it here.
test("the client bundle is source Hermes compiles (no ES classes or other syntax Hermes lacks)", async () => {
  const out = await compilePlugin({ client: join(ROOT, "index.client.tsx"), server: null });
  rmSync(TMP, { recursive: true, force: true });
  mkdirSync(TMP, { recursive: true });
  try {
    const bundle = join(TMP, "client.js");
    writeFileSync(bundle, out.clientBundle ?? "");
    const r = spawnSync(hermesc(), ["-emit-binary", "-out", join(TMP, "client.hbc"), bundle], { encoding: "utf8" });
    assert.equal(r.error, undefined, String(r.error));
    assert.equal(r.status, 0, `hermesc refused the client bundle:\n${r.stderr}`);
  } finally {
    rmSync(TMP, { recursive: true, force: true });
  }
});
