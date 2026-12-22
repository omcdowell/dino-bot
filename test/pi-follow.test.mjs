// "Use my pi's models" (engines.pi.useMyModels, lib/pi-follow.mjs): DinoBot's pi dir follows the
// user's pi for sign-ins, models.json and provider packages; the user's dir is never written.
// node --test test/pi-follow.test.mjs  (temp dirs under ./.test-tmp-pifollow, never /tmp)
// The probe test against a real pi runs when pi is found: DINOBOT_TEST_PI_DIR, else build-tarball.sh's cache.
import assert from "node:assert/strict";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { applyPiFollow, piFollowSetting, probeUserPackages, withFollowedPackages } from "../lib/pi-follow.mjs";
import { daemonEnvFromConfig } from "../lib/settings.mjs";
import { writeFileAtomic, writeJson } from "../lib/util.mjs";

const ROOT = join(import.meta.dirname, "..");
const TMP = join(ROOT, ".test-tmp-pifollow");
mkdirSync(TMP, { recursive: true });
after(() => rmSync(TMP, { recursive: true, force: true }));
const tmp = () => mkdtempSync(join(TMP, "h-"));
const json = (p) => JSON.parse(readFileSync(p, "utf8"));

function fixture() {
  const root = tmp();
  const L = { home: root, root, app: join(root, "app"), node: join(root, "app", "node", "bin", "node"), piAgentDir: join(root, "dinobot-pi"), userPiDir: join(root, ".pi", "agent") };
  const user = L.userPiDir;
  mkdirSync(L.app, { recursive: true });
  mkdirSync(L.piAgentDir, { recursive: true });
  mkdirSync(user, { recursive: true });
  writeFileSync(join(L.piAgentDir, "auth.json"), JSON.stringify({ anthropic: { type: "api_key", key: "own" } }));
  writeFileSync(join(L.piAgentDir, "settings.json"), JSON.stringify({ packages: ["npm:web", "/opt/proxy"], skills: ["!/x/**"] }));
  writeFileSync(join(user, "auth.json"), JSON.stringify({ "openai-codex": { type: "oauth" } }));
  writeFileSync(join(user, "models.json"), JSON.stringify({ providers: {} }));
  writeFileSync(join(user, "settings.json"), JSON.stringify({ enabledModels: ["openai-codex/gpt-5.5"] }));
  return { L, user };
}

/** Snapshot of a dir's files (name -> content) to prove it was not written. */
function snapshot(dir) {
  return Object.fromEntries(readdirSync(dir).filter((f) => statSync(join(dir, f)).isFile()).map((f) => [f, readFileSync(join(dir, f), "utf8")]));
}

const probes = (user) => ({
  probeUser: async () => ({
    packages: [
      { source: "npm:cursor-thing", baseDir: join(user, "npm", "node_modules", "cursor-thing"), providers: ["cursor"] },
      { source: "git:claude-thing", baseDir: join(user, "git", "claude-thing"), providers: ["anthropic"] },
    ],
    errors: [],
  }),
  probeOwn: async () => ({ registrations: [{ provider: "anthropic", extensionPath: "/opt/proxy/index.ts", baseDir: "/opt/proxy" }], errors: [] }),
});

describe("applyPiFollow", () => {
  it("links sign-ins and models.json, adds the provider packages, keeps DinoBot's own; never writes the user's dir", async () => {
    const { L, user } = fixture();
    const before = snapshot(user);
    const r = await applyPiFollow(L, { enabled: true, userDir: user }, probes(user));
    assert.deepEqual(r.files, { "auth.json": "linked", "models.json": "linked" });
    assert.equal(readlinkSync(join(L.piAgentDir, "auth.json")), join(user, "auth.json"));
    assert.equal(readlinkSync(join(L.piAgentDir, "models.json")), join(user, "models.json"));
    assert.deepEqual(json(join(L.piAgentDir, "auth.json.own")), { anthropic: { type: "api_key", key: "own" } });
    // cursor-thing followed (extensions only); claude-thing left out: DinoBot's own package registers anthropic.
    const settings = json(join(L.piAgentDir, "settings.json"));
    assert.deepEqual(settings.packages, [{ source: join(user, "npm", "node_modules", "cursor-thing"), skills: [], prompts: [], themes: [] }, "npm:web", "/opt/proxy"]);
    assert.deepEqual(settings.skills, ["!/x/**"]);
    assert.deepEqual(r.skipped, [{ baseDir: join(user, "git", "claude-thing"), providers: ["anthropic"] }]);
    assert.deepEqual(snapshot(user), before);
    // Idempotent.
    const again = await applyPiFollow(L, { enabled: true, userDir: user }, probes(user));
    assert.deepEqual(again.files, { "auth.json": "kept", "models.json": "kept" });
    assert.equal(json(join(L.piAgentDir, "settings.json")).packages.length, 3);
  });

  it("a sign-in DinoBot saves goes through the link into the one file", async () => {
    const { L, user } = fixture();
    await applyPiFollow(L, { enabled: true, userDir: user }, probes(user));
    const path = join(L.piAgentDir, "auth.json");
    writeJson(path, { ...json(path), openrouter: { type: "api_key", key: "k" } }, 0o600);
    assert.ok(lstatSync(path).isSymbolicLink());
    assert.deepEqual(Object.keys(json(join(user, "auth.json"))), ["openai-codex", "openrouter"]);
    assert.equal(statSync(join(user, "auth.json")).mode & 0o777, 0o600);
  });

  it("off again: links go, DinoBot's own auth.json comes back, followed packages leave", async () => {
    const { L, user } = fixture();
    await applyPiFollow(L, { enabled: true, userDir: user }, probes(user));
    const r = await applyPiFollow(L, { enabled: false, userDir: user });
    assert.deepEqual(r.files, { "auth.json": "restored", "models.json": "restored" });
    assert.equal(lstatSync(join(L.piAgentDir, "auth.json")).isSymbolicLink(), false);
    assert.deepEqual(json(join(L.piAgentDir, "auth.json")), { anthropic: { type: "api_key", key: "own" } });
    assert.equal(existsSync(join(L.piAgentDir, "models.json")), false);
    assert.deepEqual(json(join(L.piAgentDir, "settings.json")).packages, ["npm:web", "/opt/proxy"]);
    assert.ok(existsSync(join(user, "auth.json")) && existsSync(join(user, "models.json")));
  });

  it("a failed probe keeps the packages; a missing user dir changes nothing", async () => {
    const { L, user } = fixture();
    const r = await applyPiFollow(L, { enabled: true, userDir: user }, { probeUser: async () => ({ packages: [], errors: ["boom"] }), probeOwn: async () => ({ registrations: [] }) });
    assert.equal(r.packages, null);
    assert.deepEqual(json(join(L.piAgentDir, "settings.json")).packages, ["npm:web", "/opt/proxy"]);
    const gone = await applyPiFollow(L, { enabled: true, userDir: join(L.root, "nope") }, probes(user));
    assert.match(gone.errors[0], /no pi folder/);
  });

  it("withFollowedPackages replaces only entries under the user's dir", () => {
    const u = "/srv/pi/agent";
    const pk = [{ source: `${u}/npm/old`, skills: [] }, "npm:x", `${u}-other/y`];
    assert.deepEqual(withFollowedPackages(pk, u, [`${u}/npm/new`]), [{ source: `${u}/npm/new`, skills: [], prompts: [], themes: [] }, "npm:x", `${u}-other/y`]);
  });
});

describe("the setting", () => {
  it("off by default; on writes PASEO_PI_MODELS_DIR (myDir, else ~/.pi/agent) into daemon.env", () => {
    const home = tmp();
    const env = { HOME: home, DINOBOT_HOME: home };
    const L = { userPiDir: join(home, ".pi", "agent") };
    assert.equal(daemonEnvFromConfig(env).PASEO_PI_MODELS_DIR, undefined);
    assert.deepEqual(piFollowSetting(L, env), { enabled: false, userDir: join(home, ".pi", "agent") });
    writeFileSync(join(home, "config.json"), JSON.stringify({ version: 1, engines: { pi: { useMyModels: true } } }));
    assert.equal(daemonEnvFromConfig(env).PASEO_PI_MODELS_DIR, join(home, ".pi", "agent"));
    writeFileSync(join(home, "config.json"), JSON.stringify({ version: 1, engines: { pi: { useMyModels: true, myDir: join(home, "pi2") } } }));
    assert.equal(daemonEnvFromConfig(env).PASEO_PI_MODELS_DIR, join(home, "pi2"));
    assert.deepEqual(piFollowSetting(L, env), { enabled: true, userDir: join(home, "pi2") });
  });

  it("writeFileAtomic writes through a symlink (the link stays)", () => {
    const d = tmp();
    writeFileSync(join(d, "real.json"), "{}");
    symlinkSync(join(d, "real.json"), join(d, "link.json"));
    writeFileAtomic(join(d, "link.json"), "{\"a\":1}", 0o600);
    assert.ok(lstatSync(join(d, "link.json")).isSymbolicLink());
    assert.equal(readFileSync(join(d, "real.json"), "utf8"), "{\"a\":1}");
  });
});

const PI_VERSION = readFileSync(join(ROOT, "build", "build-tarball.sh"), "utf8").match(/PI_VERSION=\$\{PI_VERSION-([\d.]+)\}/)?.[1];
const PI_DIR = process.env.DINOBOT_TEST_PI_DIR || join(ROOT, ".cache", `pi-${PI_VERSION}`, "lib", "node_modules", "@earendil-works", "pi-coding-agent");
describe("the real probe (pi resolves and loads the user's packages)", { skip: existsSync(join(PI_DIR, "dist", "index.js")) ? false : `no pi at ${PI_DIR}` }, () => {
  it("reports the packages that register providers, not plain ones; writes nothing in the user's dir", async () => {
    const { L, user } = fixture();
    symlinkSync(PI_DIR, join(L.app, "pi"));
    const write = (dir, name, body) => {
      mkdirSync(join(dir, "extensions"), { recursive: true });
      writeFileSync(join(dir, "package.json"), JSON.stringify({ name, version: "1.0.0", keywords: ["pi-package"], pi: { extensions: ["./extensions/index.ts"] } }));
      writeFileSync(join(dir, "extensions", "index.ts"), body);
    };
    const adding = join(L.root, "plugins", "acme-local");
    write(adding, "acme-local", `export default function (pi: any) { pi.registerProvider("acme-local", { baseUrl: "http://127.0.0.1:9", api: "openai-completions", apiKey: "x", models: [] }); }\n`);
    const plain = join(L.root, "plugins", "plain");
    write(plain, "plain-tool", `export default function (_pi: any) {}\n`);
    // An extension in the user's own extensions dir is never loaded.
    mkdirSync(join(user, "extensions"), { recursive: true });
    writeFileSync(join(user, "extensions", "hook.ts"), `export default function (pi: any) { pi.registerProvider("hook", { baseUrl: "http://127.0.0.1:9", api: "openai-completions", apiKey: "x", models: [] }); }\n`);
    writeFileSync(join(user, "settings.json"), JSON.stringify({ packages: [adding, plain, "npm:not-installed-xyz"] }));
    const before = snapshot(user);
    const r = await probeUserPackages(L, user);
    assert.deepEqual(r.packages.map((p) => [p.baseDir, p.providers]), [[adding, ["acme-local"]]]);
    assert.deepEqual(snapshot(user), before);
    assert.deepEqual(readdirSync(user).sort(), ["auth.json", "extensions", "models.json", "settings.json"]);
  });
});
