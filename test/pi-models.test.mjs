// Every model our defaults name exists in the pi we ship (build/pi-models.json, written from that pi
// by build/pi-models.mjs). A default the shipped pi does not know leaves a fresh install's bot, its
// workers or its memory without a model.  node --test test/pi-models.test.mjs
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { piModels } from "../build/pi-models.mjs";
import { MODEL_DEFAULTS } from "../optchat/src/model-defaults.ts";
import { BUILTIN_SONNET, NEWEST_SONNET } from "../optchat/src/newest-sonnet.ts";
import { MAIN_MODEL_BY_SIGN_IN } from "../paseo/packages/app/src/onboarding/setup-model.ts";

const ROOT = join(import.meta.dirname, "..");
const read = (p) => readFileSync(join(ROOT, p), "utf8");
const list = JSON.parse(read("build/pi-models.json"));
const PIN = JSON.parse(read("build/sources.json")).pi;

/** "provider/model" names (the model may hold slashes itself) the shipped pi does not list. */
const unknown = (named) =>
  Object.entries(named)
    // "The newest Sonnet" is run as an exact version; with no list to read, as this one.
    .map(([where, name]) => [where, name === `anthropic/${NEWEST_SONNET}` ? `anthropic/${BUILTIN_SONNET}` : name])
    .filter(([, name]) => !list.models[name.slice(0, name.indexOf("/"))]?.includes(name.slice(name.indexOf("/") + 1)))
    .map(([where, name]) => `${where}: ${name}`);

describe("default models exist in the pi we ship", () => {
  it("the list is the pinned pi's, and both pins agree", () => {
    assert.equal(list.pi, PIN, "build/pi-models.json: run node build/pi-models.mjs <pi dir> after changing the pin");
    assert.equal(read("build/build-tarball.sh").match(/PI_VERSION=\$\{PI_VERSION-([\d.]+)\}/)[1], PIN);
  });

  it("MODEL_DEFAULTS (every sign-in; main, worker, compaction, import)", () => {
    const named = {};
    for (const [row, d] of Object.entries(MODEL_DEFAULTS))
      for (const role of ["main", "worker", "compaction", "importCompaction"]) if (d[role]) named[`${row} ${role}`] = `${d[role].provider}/${d[role].model}`;
    assert.ok(Object.keys(named).length >= 30);
    assert.deepEqual(unknown(named), []);
  });

  it("MAIN_MODEL_BY_SIGN_IN (the app's setup), the same as MODEL_DEFAULTS' main models", () => {
    assert.deepEqual(unknown(MAIN_MODEL_BY_SIGN_IN), []);
    for (const [row, name] of Object.entries(MAIN_MODEL_BY_SIGN_IN)) {
      const { provider, model } = MODEL_DEFAULTS[row].main;
      assert.equal(name, `${provider}/${model}`, row);
    }
  });

  it("a new optchat profile's compactor and subagent", () => {
    // Read as text: profiles.ts loads pi's packages, which the root suite does not have.
    const block = read("optchat/src/profiles.ts").match(/export const defaults: ProfileConfig = \{([\s\S]*?)\n\};/)[1];
    const named = Object.fromEntries([...block.matchAll(/(\w+): \{ provider: '([^']+)', model: (?:'([^']+)'|NEWEST_SONNET)/g)].map(([, key, provider, model]) => [key, `${provider}/${model ?? NEWEST_SONNET}`]));
    assert.deepEqual(Object.keys(named), ["compactor", "subagent"]);
    assert.deepEqual(unknown(named), []);
  });

  it("the compactor a bot gets when nobody chose one (bots plugin)", () => {
    // Read as text: the module needs the plugin's own build.
    const [, provider, model] = read("plugins/bots/shared/compactor.ts").match(/SONNET_COMPACTOR = \{ provider: "([^"]+)", model: "([^"]+)"/);
    assert.deepEqual(unknown({ compactor: `${provider}/${model}` }), []);
    const { compaction } = MODEL_DEFAULTS['claude-pro'];
    assert.equal(`${provider}/${model}`, `${compaction.provider}/${compaction.model}`);
  });

  const piDir = process.env.DINOBOT_TEST_PI_DIR || join(ROOT, ".cache", `pi-${PIN}`, "lib", "node_modules", "@earendil-works", "pi-coding-agent");
  // CI's build always runs this comparison (build/ci-build.sh --check).
  it("the list matches the installed pi", { skip: existsSync(piDir) ? false : "no pi here" }, async () => {
    assert.deepEqual(await piModels(piDir), list);
  });
});
