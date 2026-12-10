// Packs (R2/R4): the build splits pi, the plugin compiler, voice and HEIC out of the core tarball
// (build/split-packs.mjs); `dinobot pack add` puts one back, checked against MANIFEST.json
// (lib/packs.mjs); `dinobot update` carries added packs to the new version.
//   node --test test/packs.test.mjs   (temp dirs under ./.test-tmp-packs, never /tmp)
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { splitPacks } from "../build/split-packs.mjs";
import { piPackFetch, syncDaemonEnv, writeDaemonEnv } from "../lib/config.mjs";
import { addPack, carryPacks, packFileName, packStatus } from "../lib/packs.mjs";
import { PRODUCT_ID } from "../lib/util.mjs";

const HERE = dirname(dirname(fileURLToPath(import.meta.url)));
const TMP = join(HERE, ".test-tmp-packs");
const NAME = packFileName("x").replace(/-pack-x\.tar\.zst$/, "");

before(() => {
  rmSync(TMP, { recursive: true, force: true });
  mkdirSync(TMP, { recursive: true });
});
after(() => rmSync(TMP, { recursive: true, force: true }));

const put = (root, rel, text = rel) => {
  mkdirSync(dirname(join(root, rel)), { recursive: true });
  writeFileSync(join(root, rel), text);
};

/** A staged release with one file per pack path, named like the real stage (<id>-<os>-<arch>). */
function stage(dir, { piVersion = "1" } = {}) {
  const s = join(dir, NAME);
  rmSync(s, { recursive: true, force: true });
  put(s, "node/bin/node", "node");
  put(s, "daemon/node_modules/zod/index.js");
  put(s, "pi/dist/bundle/cli.js", `pi ${piVersion}`);
  put(s, "pi-packages/node_modules/p/index.js");
  put(s, "tools/rg/rg");
  put(s, "node/lib/node_modules/npm/bin/npm-cli.js");
  put(s, "daemon/node_modules/typescript/lib/typescript.js");
  put(s, "daemon/node_modules/esbuild/lib/main.js");
  put(s, "daemon/node_modules/@esbuild/linux-x64/bin/esbuild");
  put(s, "daemon/node_modules/sherpa-onnx-node/index.js");
  put(s, "daemon/node_modules/sherpa-onnx-linux-x64/addon.node");
  put(s, "daemon/node_modules/heic-decode/index.js");
  put(s, "daemon/node_modules/libheif-js/index.js");
  writeFileSync(join(s, "MANIFEST.json"), JSON.stringify({ name: NAME, version: "9.9.9" }));
  return s;
}

/** A split release in `dir`: {stage, out} (the stage is what the core tarball would hold). */
async function release(dir, opts = {}) {
  const out = join(dir, "out");
  mkdirSync(out, { recursive: true });
  const s = stage(dir, opts);
  await splitPacks(s, out, { env: { CORE_PACKS: opts.core ?? "" }, log: () => {} });
  return { stage: s, out };
}

/** An installed app: a copy of the split stage, plus the layout bits addPack uses. */
function install(dir, rel) {
  const root = join(dir, "home", ".dinobot");
  rmSync(root, { recursive: true, force: true });
  const app = join(root, "app");
  mkdirSync(root, { recursive: true });
  cpSync(rel.stage, app, { recursive: true });
  return { root, app, bin: join(root, "bin"), state: join(root, "state.json"), envFile: join(root, "daemon.env") };
}

test("the build moves every pack out of the core and lists its checksum in MANIFEST.json", async () => {
  const dir = join(TMP, "split");
  const rel = await release(dir);
  const m = JSON.parse(readFileSync(join(rel.stage, "MANIFEST.json"), "utf8"));
  assert.deepEqual(m.corePacks, []);
  for (const name of ["pi", "compiler", "voice", "image"]) {
    assert.match(m.packs[name].sha256, /^[0-9a-f]{64}$/, name);
    assert.ok(existsSync(join(rel.out, m.packs[name].file)), name);
    assert.equal(readFileSync(join(rel.out, `${m.packs[name].file}.sha256`), "utf8").split(" ")[0], m.packs[name].sha256);
  }
  for (const gone of ["pi", "pi-packages", "tools", "node/lib/node_modules/npm", "daemon/node_modules/typescript", "daemon/node_modules/@esbuild", "daemon/node_modules/sherpa-onnx-linux-x64", "daemon/node_modules/libheif-js"]) assert.equal(existsSync(join(rel.stage, gone)), false, gone);
  assert.ok(existsSync(join(rel.stage, "node/bin/node")));
  assert.ok(existsSync(join(rel.stage, "daemon/node_modules/zod/index.js")));
});

test("rollback flag: CORE_PACKS=pi keeps pi in the core; CORE_PACKS=all is the layout before packs", async () => {
  const pi = await release(join(TMP, "core-pi"), { core: "pi" });
  const m = JSON.parse(readFileSync(join(pi.stage, "MANIFEST.json"), "utf8"));
  assert.deepEqual(m.packs.pi, { core: true });
  assert.ok(existsSync(join(pi.stage, "pi/dist/bundle/cli.js")));
  assert.equal(existsSync(join(pi.out, `${NAME}-pack-pi.tar.zst`)), false);
  assert.ok(m.packs.voice.sha256);
  const all = await release(join(TMP, "core-all"), { core: "all" });
  const ma = JSON.parse(readFileSync(join(all.stage, "MANIFEST.json"), "utf8"));
  for (const name of ["pi", "compiler", "voice", "image"]) assert.deepEqual(ma.packs[name], { core: true });
  assert.ok(existsSync(join(all.stage, "daemon/node_modules/typescript/lib/typescript.js")));
  await assert.rejects(release(join(TMP, "core-bad"), { core: "nope" }), /unknown pack/);
});

test("pack add downloads, checks and unpacks a pack at its old paths; a second add does nothing", async () => {
  const dir = join(TMP, "add");
  const rel = await release(dir);
  const L = install(dir, rel);
  assert.equal(packStatus(L.app).pi, "missing");
  const env = { DINOBOT_PACK_BASE_URL: `file://${rel.out}` };
  const said = [];
  let setUp = null;
  const r = await addPack(L, "pi", { env, say: (s) => said.push(s), afterAdd: (n) => (setUp = n) });
  assert.deepEqual(r, { ok: true, status: "added" });
  assert.equal(readFileSync(join(L.app, "pi/dist/bundle/cli.js"), "utf8"), "pi 1");
  assert.ok(existsSync(join(L.app, "node/lib/node_modules/npm/bin/npm-cli.js")));
  assert.ok(existsSync(join(L.app, "tools/rg/rg")));
  assert.equal(setUp, "pi");
  assert.equal(packStatus(L.app).pi, "added");
  assert.ok(said.some((s) => /Downloading the pi engine pack/.test(s)));
  assert.deepEqual(await addPack(L, "pi", { env }), { ok: true, status: "added" });
  // The prefix path (sherpa-onnx-*) comes back whole.
  assert.equal((await addPack(L, "voice", { env })).ok, true);
  assert.ok(existsSync(join(L.app, "daemon/node_modules/sherpa-onnx-linux-x64/addon.node")));
  assert.deepEqual((await addPack(L, "nope", { env })).ok, false);
});

test("a pack whose checksum does not match MANIFEST.json is refused and nothing is unpacked", async () => {
  const dir = join(TMP, "tamper");
  const rel = await release(dir);
  const L = install(dir, rel);
  const file = join(rel.out, `${NAME}-pack-compiler.tar.zst`);
  writeFileSync(file, Buffer.concat([readFileSync(file), Buffer.from("x")]));
  const r = await addPack(L, "compiler", { env: { DINOBOT_PACK_BASE_URL: `file://${rel.out}` } });
  assert.equal(r.ok, false);
  assert.match(r.why, /checksum mismatch/);
  assert.equal(existsSync(join(L.app, "daemon/node_modules/typescript")), false);
  assert.equal(packStatus(L.app).compiler, "missing");
});

test("pack downloads go over https (plain http only to this computer)", async () => {
  const dir = join(TMP, "http");
  const rel = await release(dir);
  const L = install(dir, rel);
  const r = await addPack(L, "image", { env: { DINOBOT_PACK_BASE_URL: "http://example.com/rel" } });
  assert.equal(r.ok, false);
  assert.match(r.why, /https only/);
});

test("update carries added packs: copied when unchanged, downloaded when the pack changed", async () => {
  const dir = join(TMP, "carry");
  const v1 = await release(join(dir, "v1"));
  const L = install(dir, v1);
  const env1 = { DINOBOT_PACK_BASE_URL: `file://${v1.out}` };
  assert.equal((await addPack(L, "pi", { env: env1 })).ok, true);
  assert.equal((await addPack(L, "image", { env: env1 })).ok, true);
  // v2: pi changed, image the same bytes.
  const v2 = await release(join(dir, "v2"), { piVersion: "2" });
  const next = join(dir, "app.new");
  cpSync(v2.stage, next, { recursive: true });
  const r = await carryPacks({ oldApp: L.app, nextApp: next, dlDir: join(dir, "dl"), baseUrl: `file://${v2.out}` });
  assert.equal(r.ok, true, r.why);
  const how = Object.fromEntries(r.carried.map((c) => [c.name, c.how]));
  assert.equal(how.pi, "downloaded");
  // Reproducible packs (GNU tar): the unchanged image pack is copied; elsewhere it is downloaded.
  assert.ok(["copied", "downloaded"].includes(how.image));
  assert.equal(how.voice, undefined); // never added: stays on demand
  assert.equal(readFileSync(join(next, "pi/dist/bundle/cli.js"), "utf8"), "pi 2");
  assert.equal(packStatus(next).pi, "added");
  assert.equal(packStatus(next).image, "added");
  assert.equal(packStatus(next).voice, "missing");
});

test("an install from before packs (everything in core) keeps every pack on update", async () => {
  const dir = join(TMP, "legacy");
  const old = await release(join(dir, "old"), { core: "all" });
  const v2 = await release(join(dir, "v2"));
  const next = join(dir, "app.new");
  cpSync(v2.stage, next, { recursive: true });
  const r = await carryPacks({ oldApp: old.stage, nextApp: next, dlDir: join(dir, "dl"), baseUrl: `file://${v2.out}` });
  assert.equal(r.ok, true, r.why);
  assert.deepEqual(r.carried.map((c) => c.name).sort(), ["compiler", "image", "pi", "voice"]);
  assert.deepEqual(Object.values(packStatus(next)), ["added", "added", "added", "added"]);
});

test("a pack that cannot be fetched stops the update before anything is swapped", async () => {
  const dir = join(TMP, "carry-fail");
  const v1 = await release(join(dir, "v1"));
  const L = install(dir, v1);
  assert.equal((await addPack(L, "pi", { env: { DINOBOT_PACK_BASE_URL: `file://${v1.out}` } })).ok, true);
  const v2 = await release(join(dir, "v2"), { piVersion: "2" });
  rmSync(join(v2.out, `${NAME}-pack-pi.tar.zst`));
  const next = join(dir, "app.new");
  cpSync(v2.stage, next, { recursive: true });
  const r = await carryPacks({ oldApp: L.app, nextApp: next, dlDir: join(dir, "dl"), baseUrl: `file://${v2.out}` });
  assert.equal(r.ok, false);
  assert.match(r.why, /pi pack/);
});

test("the pi wrapper fetches the pi pack first when the app has no pi; a model-list probe does not", () => {
  const dir = join(TMP, "wrapper");
  const L = { app: join(dir, "app"), bin: join(dir, "bin") };
  mkdirSync(L.bin, { recursive: true });
  const calls = join(dir, "calls");
  // A stand-in for `dinobot pack add pi`: records the call and puts pi in place.
  const fake = join(L.bin, PRODUCT_ID);
  writeFileSync(fake, `#!/bin/sh\necho "$@" >> "${calls}"\nmkdir -p "${L.app}/pi/dist/bundle" && touch "${L.app}/pi/dist/bundle/cli.js"\n`);
  chmodSync(fake, 0o755);
  const script = `${piPackFetch(L)}echo ran-pi\n`;
  const run = (env, ...args) => spawnSync("sh", ["-c", script, "pi", ...args], { env: { PATH: "/usr/bin:/bin", ...env }, encoding: "utf8" });

  const probe = run({ PASEO_PACK_NO_FETCH: "1" }, "--mode", "rpc");
  assert.equal(probe.status, 3);
  assert.match(probe.stderr, /downloads when a pi bot first runs/);
  const version = run({}, "--version");
  assert.equal(version.status, 3, "Paseo's executable check (`pi --version`) is not a use");
  assert.equal(existsSync(calls), false, "neither probe may download");

  const use = run({});
  assert.equal(use.status, 0, use.stderr);
  assert.equal(use.stdout.trim(), "ran-pi");
  assert.equal(readFileSync(calls, "utf8").trim(), "pack add pi");

  assert.equal(run({}).stdout.trim(), "ran-pi");
  assert.equal(readFileSync(calls, "utf8").trim().split("\n").length, 1, "pi present: no second download");
});

test("daemon.env names the pack command; update adds it to an older daemon.env once", () => {
  const dir = join(TMP, "env");
  const L = { home: dir, root: join(dir, ".d"), app: join(dir, ".d/app"), bin: join(dir, ".d/bin"), node: "node", envFile: join(dir, ".d/daemon.env"), paseoHome: join(dir, ".d/p"), botsRoot: join(dir, "bots"), piAgentDir: join(dir, ".d/pi") };
  mkdirSync(L.root, { recursive: true });
  const env = writeDaemonEnv(L, { port: 1, listen: "127.0.0.1:1", directEndpoints: [] });
  assert.match(env.PASEO_PACK_COMMAND, /\/\.d\/bin\/[a-z]+$/);
  writeFileSync(L.envFile, "PASEO_HOME=/p\nPASEO_PASSWORD=pw\n");
  syncDaemonEnv(L, { HOME: dir });
  const once = readFileSync(L.envFile, "utf8");
  assert.match(once, /^PASEO_HOME=\/p$/m);
  assert.match(once, /^PASEO_PASSWORD=pw$/m);
  assert.equal(once.match(/^PASEO_PACK_COMMAND=.+\/\.d\/bin\/[a-z]+$/gm)?.length, 1);
  syncDaemonEnv(L, { HOME: dir });
  assert.equal(readFileSync(L.envFile, "utf8"), once, "a second update changes nothing");
});
