// R15 typed config: DINOBOT_HOME/config.json, its schema, the env-var registry and docs/config.md,
// the legacy env rollback, answers files, `dinobot config`, and daemon.env generated from config.
//   node --test test/config-schema.test.mjs   (temp HOMEs under ./.test-tmp-config-schema)
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, beforeEach, describe, it } from "node:test";
import { renderDoc, DOC_PATH } from "../build/config-doc.mjs";
import { scanEnv } from "../build/env-scan.mjs";
import { applyConfigToArgs, configCommand } from "../lib/cli.mjs";
import { syncDaemonEnv } from "../lib/config.mjs";
import { coerce, LEGACY_ENV, SCHEMA, validateConfig } from "../lib/config-schema.mjs";
import { installEnvPath, saveInstallEnv } from "../lib/install-env.mjs";
import {
  adoptDaemonEnvSettings,
  configPath,
  daemonEnvFromConfig,
  daemonEnvGenerated,
  daemonEnvGeneration,
  daemonEnvHeader,
  legacyEnvSet,
  readAnswersFile,
  readConfig,
  resetDeprecationLog,
  resolveSetting,
  setting,
  writeConfig,
} from "../lib/settings.mjs";
import { layout, PRODUCT_ID } from "../lib/util.mjs";

const HERE = join(import.meta.dirname, "..");
const TMP = join(HERE, ".test-tmp-config-schema");
rmSync(TMP, { recursive: true, force: true });
mkdirSync(TMP, { recursive: true });
after(() => rmSync(TMP, { recursive: true, force: true }));
let n = 0;
/** A throwaway HOME with its DINOBOT_HOME. -> env */
function home() {
  const h = join(TMP, `h${++n}`);
  mkdirSync(h, { recursive: true });
  return { HOME: h, DINOBOT_HOME: join(h, `.${PRODUCT_ID}`), PATH: process.env.PATH };
}
const REGISTRY = JSON.parse(readFileSync(join(HERE, "lib", "env-registry.json"), "utf8"));
const KINDS = new Set(["override", "flag", "daemon", "daemon-tuning", "internal", "external", "test", "build", "dev"]);
beforeEach(() => resetDeprecationLog());

describe("registry and docs (contract)", () => {
  const scanned = scanEnv(HERE);
  const fromSchema = new Set(Object.values(SCHEMA).flatMap((s) => [s.env, s.daemonEnv].filter(Boolean)));
  it("every variable the code reads is in lib/env-registry.json or the schema", () => {
    const missing = [...scanned.keys()].filter((name) => !REGISTRY.vars[name] && !fromSchema.has(name));
    assert.deepEqual(missing, [], `classify these in lib/env-registry.json (then node build/config-doc.mjs):\n${missing.map((m) => `${m}  ${scanned.get(m).join(" ")}`).join("\n")}`);
  });
  it("the scan counts variables read through a name constant (env[X_ENV])", () => {
    const dir = join(TMP, "scan");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "a.ts"), 'export const IDLE_ENV = "DINOBOT_X_IDLE";\nconst T_ENV_KEY: string = "PASEO_X_T";\nconst e = env[IDLE_ENV];\n');
    assert.deepEqual([...scanEnv(dir, ["a.ts"]).keys()], ["DINOBOT_X_IDLE", "PASEO_X_T"]);
  });
  it("no stale registry entries; every entry has a known kind; schema names are not repeated there", () => {
    const stale = Object.keys(REGISTRY.vars).filter((name) => !scanned.has(name));
    assert.deepEqual(stale, [], "no longer read anywhere: remove from lib/env-registry.json");
    for (const [name, e] of Object.entries(REGISTRY.vars)) {
      assert.ok(KINDS.has(e.kind), `${name}: kind ${e.kind}`);
      assert.ok(!fromSchema.has(name), `${name} is a config key's variable: the schema lists it`);
      if (e.kind === "daemon") assert.ok(e.key, `${name}: daemon variables name their daemon config key`);
    }
  });
  it("docs/config.md is generated and up to date", () => {
    assert.equal(readFileSync(DOC_PATH, "utf8"), renderDoc(REGISTRY), "run: node build/config-doc.mjs");
  });
  it("the doc lists every legacy variable with its key, and every registry variable", () => {
    const doc = readFileSync(DOC_PATH, "utf8");
    for (const [name, key] of Object.entries(LEGACY_ENV)) assert.match(doc, new RegExp(`\\| \`${name}\` \\| \`${key.replaceAll(".", "\\.")}\``));
    for (const name of Object.keys(REGISTRY.vars)) assert.ok(doc.includes(`\`${name}\``), name);
  });
  it("every schema key has a type, a doc line and a valid default", () => {
    for (const [key, s] of Object.entries(SCHEMA)) {
      assert.ok(s.doc, `${key}: doc`);
      if (s.default !== undefined) assert.deepEqual(coerce(key, s.default, { fromString: false }), { ok: true, value: s.default }, key);
      if (s.invert) assert.equal(s.type, "bool", `${key}: invert is for bools`);
    }
  });
});

describe("schema", () => {
  it("coerces strings (env, config set) and checks JSON (config.json) strictly", () => {
    assert.deepEqual(coerce("network.port", "6800"), { ok: true, value: 6800 });
    assert.equal(coerce("network.port", "70000").ok, false);
    assert.equal(coerce("network.port", "6800", { fromString: false }).ok, false, "JSON must be a number");
    assert.deepEqual(coerce("service.herdr", "off"), { ok: true, value: false });
    assert.equal(coerce("service.herdr", "maybe").ok, false);
    assert.deepEqual(coerce("engines.claudeCode.runtime", "TUI"), { ok: true, value: "tui" });
    assert.deepEqual(coerce("setup.extras", "coordinator, import"), { ok: true, value: ["coordinator", "import"] });
    assert.match(coerce("setup.extras", ["nope"]).error, /unknown item nope/);
  });
  it("unknown keys and sections are errors, not ignored", () => {
    const r = validateConfig({ version: 1, network: { prot: 1 }, netwrk: {}, user: { name: "Sam" } });
    assert.deepEqual(r.values, { "user.name": "Sam" });
    assert.deepEqual(r.errors, ['unknown section "netwrk"', 'unknown setting "network.prot"']);
    assert.match(validateConfig({ version: 2 }).errors[0], /version: expected 1/);
  });
});

describe("resolver: env (deprecated, wins) > config.json > install.env > default", () => {
  it("order and source", () => {
    const env = home();
    assert.deepEqual(resolveSetting("engines.claudeCode.runtime", env), { key: "engines.claudeCode.runtime", value: "sdk", source: "default" });
    saveInstallEnv({ DINOBOT_PORT: "6801" }, installEnvPath(env.HOME));
    assert.equal(resolveSetting("network.port", env).source, "install.env");
    writeConfig(env, { "network.port": 6802, "engines.claudeCode.runtime": "tui" });
    assert.deepEqual(resolveSetting("network.port", env), { key: "network.port", value: 6802, source: "config.json" });
    const lines = [];
    const r = resolveSetting("network.port", { ...env, DINOBOT_PORT: "6803" }, { log: (l) => lines.push(l) });
    assert.deepEqual(r, { key: "network.port", value: 6803, source: "env DINOBOT_PORT" }, "the old variable still wins: the rollback");
    assert.equal(lines.length, 1);
    assert.equal(lines[0], `${PRODUCT_ID}: DINOBOT_PORT is deprecated; set "network.port" in ${configPath(env)} instead (\`${PRODUCT_ID} config set network.port <value>\`). It is still read in this release.`);
  });
  it("the deprecation line is logged once per variable and process", () => {
    const env = { ...home(), DINOBOT_CC_RUNTIME: "tui", DINOBOT_NO_OPEN: "1" };
    const lines = [];
    const log = (l) => lines.push(l);
    for (let i = 0; i < 3; i++) {
      assert.equal(setting("engines.claudeCode.runtime", env, { log }), "tui");
      assert.equal(setting("pairing.openQrImage", env, { log }), false, "DINOBOT_NO_OPEN=1 -> false");
    }
    assert.equal(lines.length, 2);
  });
  it("inverted legacy flags: DINOBOT_NO_PATH_LINK=0 means keep the link", () => {
    const env = home();
    assert.equal(setting("install.pathLink", { ...env, DINOBOT_NO_PATH_LINK: "0" }, { log() {} }), true);
    assert.equal(setting("install.pathLink", { ...env, DINOBOT_NO_PATH_LINK: "yes" }, { log() {} }), false);
  });
  it("an invalid old value is ignored with a line; config.json is used", () => {
    const env = home();
    writeConfig(env, { "engines.claudeCode.runtime": "tui" });
    const lines = [];
    assert.equal(setting("engines.claudeCode.runtime", { ...env, DINOBOT_CC_RUNTIME: "bogus" }, { log: (l) => lines.push(l) }), "tui");
    assert.match(lines.at(-1), /ignoring DINOBOT_CC_RUNTIME: .*expected one of sdk, tui/);
  });
  it("DINOBOT_HOME picks the config file (R7's resolver unchanged)", () => {
    const env = home();
    assert.equal(configPath(env), join(env.DINOBOT_HOME, "config.json"));
    const other = { ...env, DINOBOT_HOME: join(env.HOME, "second") };
    writeConfig(other, { "user.name": "Second" });
    assert.equal(setting("user.name", env), undefined);
    assert.equal(setting("user.name", other), "Second");
  });
});

describe("config.json writes", () => {
  it("merges, removes with null, mode 600, version first, writes only on a change; keeps R7's retention keys", () => {
    const env = home();
    mkdirSync(env.DINOBOT_HOME, { recursive: true });
    writeFileSync(configPath(env), JSON.stringify({ retention: { mediaDays: 30 } }));
    assert.deepEqual(writeConfig(env, { "user.name": "Sam", "network.port": 6810 }), ["user.name", "network.port"]);
    assert.equal(statSync(configPath(env)).mode & 0o777, 0o600);
    const doc = JSON.parse(readFileSync(configPath(env), "utf8"));
    assert.deepEqual(Object.keys(doc), ["version", "retention", "user", "network"]);
    assert.equal(doc.retention.mediaDays, 30);
    assert.deepEqual(writeConfig(env, { "user.name": "Sam" }), []);
    assert.deepEqual(writeConfig(env, { "network.port": null }), ["network.port"]);
    assert.equal(readConfig(env).values["network.port"], undefined);
    assert.throws(() => writeConfig(env, { "network.prot": 1 }), /unknown setting "network.prot"/);
  });
});

describe("answers file", () => {
  it("only answerable keys; every problem at once", () => {
    const env = home();
    const ok = join(env.HOME, "ok.json");
    writeFileSync(ok, JSON.stringify({ user: { name: "Sam" }, service: { manager: "none", herdr: false }, setup: { extras: ["coordinator"] } }));
    assert.deepEqual(readAnswersFile(ok), { "user.name": "Sam", "service.manager": "none", "service.herdr": false, "setup.extras": ["coordinator"] });
    const bad = join(env.HOME, "bad.json");
    writeFileSync(bad, JSON.stringify({ user: { nmae: "x" }, network: { port: "6767" }, daemon: { directE2ee: "optional" } }));
    assert.throws(() => readAnswersFile(bad), (e) => {
      assert.match(e.message, /unknown setting "user.nmae"/);
      assert.match(e.message, /network.port: expected a whole number/);
      assert.match(e.message, /"daemon.directE2ee" cannot be set in an answers file/);
      return true;
    });
    assert.throws(() => readAnswersFile(join(env.HOME, "none.json")), /not found/);
  });
  it("applyConfigToArgs: config answers fill what the command line did not say", () => {
    const env = home();
    writeConfig(env, { "user.name": "Sam", "service.manager": "none", "service.herdr": false, "setup.signInHere": true });
    assert.deepEqual(applyConfigToArgs({ _: ["setup"] }, env), { _: ["setup"], name: "Sam", service: "none", "no-herdr": true, "signin-here": true });
    assert.equal(applyConfigToArgs({ _: [], name: "Cli", service: "systemd" }, env).name, "Cli", "the command line wins");
  });
});

describe("daemon.env generated from config", () => {
  const envText = (L) => readFileSync(L.envFile, "utf8");
  function installed(extra = "") {
    const env = home();
    const L = layout({ ...env });
    mkdirSync(L.root, { recursive: true });
    writeFileSync(L.envFile, `PASEO_HOME=${L.paseoHome}\nPASEO_LISTEN=0.0.0.0:6767\nPASEO_PASSWORD=pw\nPASEO_DIRECT_E2EE=required\n${extra}`);
    return { env, L };
  }
  it("defaults; userspace listen -> PASEO_TRUST_LOOPBACK=false", () => {
    const env = home();
    assert.deepEqual(daemonEnvFromConfig(env), { DINOBOT_CC_RUNTIME: "sdk", PASEO_DIRECT_E2EE: "required" });
    assert.deepEqual(daemonEnvFromConfig(env, { userspace: true }), { DINOBOT_CC_RUNTIME: "sdk", PASEO_DIRECT_E2EE: "required", PASEO_TRUST_LOOPBACK: "false" });
  });
  it("a pre-R15 hand edit (DINOBOT_CC_RUNTIME=tui) is adopted into config.json once, then the file is generated", () => {
    const { env, L } = installed("DINOBOT_CC_RUNTIME=tui\n");
    assert.equal(syncDaemonEnv(L, { PATH: env.PATH }), true);
    assert.equal(readConfig(env).values["engines.claudeCode.runtime"], "tui", "kept, not lost");
    const t = envText(L);
    assert.ok(daemonEnvGenerated(t), t);
    assert.match(t, /^PASEO_PASSWORD=pw$/m, "secrets and the listen address are kept");
    assert.match(t, /^DINOBOT_CC_RUNTIME=tui$/m);
    assert.equal(syncDaemonEnv(L, { PATH: env.PATH }), false, "no change: no write");
    // `config unset` must not bring tui back from the generated file.
    writeConfig(env, { "engines.claudeCode.runtime": null });
    assert.deepEqual(adoptDaemonEnvSettings(env, t), []);
    syncDaemonEnv(L, { PATH: env.PATH });
    assert.match(envText(L), /^DINOBOT_CC_RUNTIME=sdk$/m);
  });
  it("`dinobot config set` writes config.json, regenerates daemon.env and says to restart", () => {
    const { env, L } = installed();
    const out = [];
    configCommand(L, { _: ["config", "set", "daemon.directE2ee", "optional"] }, { env: { PATH: env.PATH }, print: (l) => out.push(l) });
    assert.equal(out[0], `daemon.directE2ee = optional (${configPath(env)})`);
    assert.match(out[1], /^Restart .*: \S+ stop && \S+ start$/);
    assert.match(envText(L), /^PASEO_DIRECT_E2EE=optional$/m);
    out.length = 0;
    configCommand(L, { _: ["config", "set", "daemon.directE2ee", "optional"] }, { env: { PATH: env.PATH }, print: (l) => out.push(l) });
    assert.deepEqual(out, ["daemon.directE2ee is already optional."]);
    assert.throws(() => configCommand(L, { _: ["config", "set", "network.port", "abc"] }, { env, print() {} }), /expected a whole number/);
    assert.throws(() => configCommand(L, { _: ["config", "set", "nope.key", "1"] }, { env, print() {} }), /unknown setting "nope.key"/);
  });
  it("`dinobot config show`: value and source, and the deprecated variables in use", () => {
    const { env, L } = installed();
    writeConfig(env, { "user.name": "Sam" });
    const out = [];
    configCommand(L, { _: ["config", "show"] }, { env: { PATH: env.PATH, DINOBOT_CLAUDE_PLAN: "max" }, print: (l) => out.push(l) });
    assert.equal(out[0], configPath(env));
    assert.match(out.find((l) => l.includes("user.name")), /user\.name\s+Sam\s+config\.json$/);
    assert.match(out.find((l) => l.includes("engines.claudeCode.plan")), /max\s+env DINOBOT_CLAUDE_PLAN$/);
    assert.match(out.find((l) => l.includes("engines.claudeCode.runtime")), /sdk\s+default$/);
    assert.match(out.at(-1), /^deprecated: DINOBOT_CLAUDE_PLAN is set; it overrides engines\.claudeCode\.plan in this release only/);
  });
});

describe("the Paseo/bots settings (daemon.env, generation 2)", () => {
  const envText = (L) => readFileSync(L.envFile, "utf8");
  const R15_HEADER = "# Generated from config.json by dinobot: change settings with `dinobot config set` (docs/config.md).";
  function installed(lines, header = daemonEnvHeader()) {
    const env = home();
    const L = layout({ ...env });
    mkdirSync(L.root, { recursive: true });
    writeFileSync(L.envFile, `${header}\nPASEO_HOME=${L.paseoHome}\nPASEO_LISTEN=0.0.0.0:6767\nPASEO_PASSWORD=pw\nDINOBOT_CC_RUNTIME=sdk\nPASEO_DIRECT_E2EE=required\n${lines}`);
    return { env, L };
  }
  it("each key carries its old variable and writes it to daemon.env, and only once in the schema", () => {
    const newer = Object.entries(SCHEMA).filter(([, s]) => s.since === 2);
    assert.ok(newer.length >= 30, `${newer.length}`);
    for (const [key, s] of newer) {
      assert.ok(s.daemonEnv && s.env === s.daemonEnv && s.whenSet, key);
      if (s.default !== undefined) assert.equal(coerce(key, s.default, { fromString: false }).ok, true, key);
    }
    const names = Object.values(SCHEMA).map((s) => s.daemonEnv).filter(Boolean);
    assert.equal(new Set(names).size, names.length, "one key per daemon.env variable");
  });
  it("defaults write nothing (the daemon's own defaults apply); set keys are written, bools as 1/0", () => {
    const env = home();
    const base = daemonEnvFromConfig(env);
    assert.deepEqual(Object.keys(base).sort(), ["DINOBOT_CC_RUNTIME", "PASEO_DIRECT_E2EE"]);
    writeConfig(env, { "daemon.sync.cursors": false, "bots.autoResume": true, "daemon.pluginHost": "child", "engines.idleMinutes": 0, "optchat.searchProviders": ["brave", "exa"], "dictation.blockPauseMs": 450.5 });
    const out = daemonEnvFromConfig(env);
    assert.equal(out.PASEO_SYNC_CURSORS, "0");
    assert.equal(out.DINOBOT_AUTO_RESUME, "1", "set to the default explicitly: written, harmless");
    assert.equal(out.PASEO_PLUGIN_HOST, "child");
    assert.equal(out.DINOBOT_ENGINE_IDLE_MINUTES, "0");
    assert.equal(out.OPTCHAT_SEARCH_PROVIDERS, "brave,exa");
    assert.equal(out.PASEO_DICTATION_BLOCK_PAUSE_MS, "450.5");
  });
  it("values as the daemon's variables take them: =0 flags, never/off minutes, numbers", () => {
    assert.deepEqual(coerce("daemon.uploads.acks", "0"), { ok: true, value: false });
    assert.deepEqual(coerce("engines.idleMinutes", "never"), { ok: true, value: 0 });
    assert.deepEqual(coerce("engines.idleMinutes", "OFF"), { ok: true, value: 0 });
    assert.deepEqual(coerce("engines.idleMinutes", "2.5"), { ok: true, value: 2.5 });
    assert.equal(coerce("engines.idleMinutes", "soon").ok, false);
    assert.equal(coerce("engines.idleMinutes", "").ok, false);
    assert.equal(coerce("daemon.priority.lingerMs", "1.5").ok, false, "int stays whole");
    assert.equal(coerce("bots.scheduler", "cron").ok, false);
  });
  it("a rollback flag typed into daemon.env by hand moves into config.json and stays in daemon.env (R15 file and newer)", () => {
    for (const header of [R15_HEADER, daemonEnvHeader()]) {
      const { env, L } = installed("DINOBOT_AUTO_RESUME=0\nPASEO_PLUGIN_HOST=child\nDINOBOT_ENGINE_IDLE_MINUTES=never\nPASEO_UPLOAD_ACKS=1\nDINOBOT_CC_RUNTIME=tui\nPASEO_MOCK_PROVIDERS=1\n", header);
      syncDaemonEnv(L, { PATH: env.PATH });
      const v = readConfig(env).values;
      assert.equal(v["bots.autoResume"], false, header);
      assert.equal(v["daemon.pluginHost"], "child");
      assert.equal(v["engines.idleMinutes"], 0);
      assert.ok(!("daemon.uploads.acks" in v), "a default is not adopted");
      assert.ok(!("engines.claudeCode.runtime" in v), "R15's keys come from config in a generated file");
      const t = envText(L);
      assert.equal(daemonEnvGeneration(t), 2);
      assert.match(t, /^DINOBOT_AUTO_RESUME=0$/m);
      assert.match(t, /^PASEO_PLUGIN_HOST=child$/m);
      assert.match(t, /^DINOBOT_ENGINE_IDLE_MINUTES=0$/m);
      assert.doesNotMatch(t, /^PASEO_UPLOAD_ACKS=/m);
      assert.match(t, /^PASEO_MOCK_PROVIDERS=1$/m, "other hand lines are kept");
      assert.match(t, /^PASEO_PASSWORD=pw$/m);
    }
  });
  it("a hand-made (pre-R15) daemon.env: every setting is adopted", () => {
    const env = home();
    const L = layout({ ...env });
    mkdirSync(L.root, { recursive: true });
    writeFileSync(L.envFile, "PASEO_PASSWORD=pw\nDINOBOT_CC_RUNTIME=tui\nPASEO_COMPACT_V2=0\n");
    syncDaemonEnv(L, { PATH: env.PATH });
    assert.deepEqual(readConfig(env).values, { "engines.claudeCode.runtime": "tui", "daemon.sync.compactV2": false });
  });
  it("`config unset` of an adopted flag sticks; `config set` from a bot's terminal is not undone by the inherited variable", () => {
    const { env, L } = installed("DINOBOT_AUTO_RESUME=0\n");
    const inherited = { PATH: env.PATH, DINOBOT_AUTO_RESUME: "0", DINOBOT_CC_RUNTIME: "sdk", PASEO_DIRECT_E2EE: "required" };
    const out = [];
    configCommand(L, { _: ["config", "unset", "bots.autoResume"] }, { env: inherited, print: (l) => out.push(l) });
    assert.ok(!("bots.autoResume" in readConfig(env).values), out.join("\n"));
    assert.doesNotMatch(envText(L), /^DINOBOT_AUTO_RESUME=/m);
    syncDaemonEnv(L, inherited);
    assert.doesNotMatch(envText(L), /^DINOBOT_AUTO_RESUME=/m, "still gone on the next write (update)");
    assert.ok(!out.some((l) => l.startsWith("Note:")), out.join("\n"));
    // R15's runtime: the bot's terminal has DINOBOT_CC_RUNTIME=sdk from daemon.env; that is not an override.
    out.length = 0;
    resetDeprecationLog();
    const logged = [];
    assert.equal(resolveSetting("engines.claudeCode.runtime", { ...env, DINOBOT_CC_RUNTIME: "sdk" }, { log: (l) => logged.push(l) }).source, "default");
    assert.deepEqual(logged, []);
    assert.deepEqual(legacyEnvSet({ ...env, DINOBOT_CC_RUNTIME: "sdk" }), []);
    configCommand(L, { _: ["config", "set", "engines.claudeCode.runtime", "tui"] }, { env: inherited, print: (l) => out.push(l) });
    assert.match(envText(L), /^DINOBOT_CC_RUNTIME=tui$/m);
    // A different value in the environment is still an override (R15's rollback).
    assert.equal(resolveSetting("engines.claudeCode.runtime", { ...env, DINOBOT_CC_RUNTIME: "sdk" }, { log() {} }).source, "env DINOBOT_CC_RUNTIME");
  });
  it("the CLI does not take a Paseo/bots variable from its own environment (the daemon reads it itself)", () => {
    const env = home();
    const r = resolveSetting("bots.autoResume", { ...env, DINOBOT_AUTO_RESUME: "0" }, { log() {} });
    assert.deepEqual([r.value, r.source], [true, "default"]);
    assert.deepEqual(legacyEnvSet({ ...env, DINOBOT_AUTO_RESUME: "0" }), []);
  });
  it("the header still starts the way older versions look for (rollback reads it as generated)", () => {
    assert.ok(daemonEnvHeader().startsWith("# Generated from config.json"));
    assert.equal(daemonEnvGeneration(R15_HEADER), 1);
    assert.equal(daemonEnvGeneration("PASEO_PASSWORD=x"), 0);
  });
});

describe("the command line (a throwaway HOME)", () => {
  const cli = (env, ...argv) => spawnSync(process.execPath, [join(HERE, "lib", "cli.mjs"), ...argv], { env, encoding: "utf8" });
  it("dinobot config set / get / check, and a deprecation line on stderr from an old variable", () => {
    const env = home();
    let r = cli(env, "config", "set", "engines.claudeCode.plan", "max");
    assert.equal(r.status, 0, r.stderr);
    assert.equal(cli(env, "config", "get", "engines.claudeCode.plan").stdout.trim(), "max");
    r = cli({ ...env, DINOBOT_CLAUDE_PLAN: "pro" }, "config", "get", "engines.claudeCode.plan");
    assert.equal(r.stdout.trim(), "pro", "env still wins this release");
    assert.match(cli(env, "config", "check").stdout, /: OK$/m);
    writeFileSync(configPath(env), JSON.stringify({ engines: { claudeCode: { plan: "ultra" } } }));
    r = cli(env, "config", "check");
    assert.equal(r.status, 1);
    assert.match(r.stdout, /engines\.claudeCode\.plan: expected one of pro, max/);
    const answers = join(env.HOME, "answers.json");
    writeFileSync(answers, JSON.stringify({ user: { name: "Sam" } }));
    assert.match(cli(env, "config", "check", "--answers-file", answers).stdout, /answers file OK: user\.name/);
    assert.ok(!existsSync(join(env.HOME, ".config", PRODUCT_ID, "install.env")), "config commands do not write install.env");
  });
});
