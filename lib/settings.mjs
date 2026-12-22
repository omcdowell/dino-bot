// Reads DinoBot's settings: DINOBOT_HOME/config.json, checked against lib/config-schema.mjs.
//
//   setting(key, env)   one typed value. Where it comes from, first match wins:
//     1. the legacy environment variable (schema `env`), still read for one release, so an old
//        setting keeps working (the rollback); it logs one deprecation line per process. Not for
//        the Paseo/bots settings (`since` 2): the daemon reads those variables itself, and a line
//        typed into daemon.env moves into config.json (adoptDaemonEnvSettings). A variable equal
//        to daemon.env's line is inherited from the daemon, not an override;
//     2. DINOBOT_HOME/config.json;
//     3. ~/.config/dinobot/install.env (network.* only: the shared-Mac settings that survive an
//        uninstall, lib/install-env.mjs);
//     4. the schema default.
//   DINOBOT_HOME itself is resolved by lib/data-root.mjs (unchanged), so config.json is per install.
//
// The daemon and the bots plugin keep reading their environment: daemon.env is generated from this
// config (syncDaemonEnv), so it is an output, not a second place to configure things.
import { existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve as resolvePath } from "node:path";
import { dinobotHome } from "./data-root.mjs";
import { coerce, CONFIG_VERSION, DAEMON_ENV_GEN, flatten, LEGACY_ENV, SCHEMA, unflatten, validateConfig } from "./config-schema.mjs";
import { installEnvPath, readInstallEnv } from "./install-env.mjs";
import { PRODUCT_ID, readEnvFileText, writeFileAtomic } from "./util.mjs";

export const configPath = (env = process.env) => join(dinobotHome(env), "config.json");

/** install.env names -> config keys (the file keeps its env-style names: older versions read it). */
const INSTALL_ENV_KEYS = { DINOBOT_TAILNET_ADDRESS: "network.tailnetAddress", DINOBOT_TAILSCALE_BIN: "network.tailscaleBin", DINOBOT_TAILSCALE_SOCKET: "network.tailscaleSocket", DINOBOT_PORT: "network.port" };

const cache = new Map(); // path -> {mtimeMs, size, parsed}

/** config.json, parsed and checked. -> {path, exists, doc, values: {"a.b": v}, errors: [...]} */
export function readConfig(env = process.env, path = configPath(env)) {
  let st = null;
  try {
    st = statSync(path);
  } catch {
    return { path, exists: false, doc: {}, values: {}, errors: [] };
  }
  const hit = cache.get(path);
  if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) return hit.parsed;
  let doc = {};
  let errors = [];
  try {
    doc = JSON.parse(readFileSync(path, "utf8"));
  } catch (e) {
    errors = [`not valid JSON (${e.message})`];
  }
  const checked = errors.length ? { values: {}, errors } : validateConfig(doc);
  const parsed = { path, exists: true, doc, values: checked.values, errors: checked.errors };
  cache.set(path, { mtimeMs: st.mtimeMs, size: st.size, parsed });
  return parsed;
}

const warned = new Set();
/** The one deprecation line per variable and process (stderr: the terminal, or the service's log). */
export function deprecationLine(name, key, env = process.env) {
  return `${PRODUCT_ID}: ${name} is deprecated; set "${key}" in ${configPath(env)} instead (\`${PRODUCT_ID} config set ${key} <value>\`). It is still read in this release.`;
}
function warnOnce(name, key, env, log) {
  if (warned.has(name)) return;
  warned.add(name);
  log(deprecationLine(name, key, env));
}
const stderrLog = (line) => process.stderr.write(`${line}\n`);

/** Tests: forget which deprecations were logged. */
export function resetDeprecationLog() {
  warned.clear();
}

const daemonEnvCache = new Map(); // path -> {mtimeMs, size, vars}
/** This install's daemon.env, parsed ({} when missing). */
function daemonEnvFile(env) {
  const path = join(dinobotHome(env), "daemon.env");
  let st;
  try {
    st = statSync(path);
  } catch {
    return {};
  }
  const hit = daemonEnvCache.get(path);
  if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) return hit.vars;
  let vars = {};
  try {
    vars = readEnvFileText(readFileSync(path, "utf8"));
  } catch {}
  daemonEnvCache.set(path, { mtimeMs: st.mtimeMs, size: st.size, vars });
  return vars;
}

/**
 * The legacy variable's value for `key`, if set and valid. -> {value} | {error} | null
 * A daemon.env variable with the same value as this install's daemon.env is not an override: the
 * process inherited it from the daemon (a bot's terminal running `dinobot config set`), and taking
 * it would undo the change being made.
 */
function legacyValue(key, env) {
  const s = SCHEMA[key];
  const raw = s.env ? env[s.env] : undefined;
  if (raw === undefined || raw === "") return null;
  // The Paseo/bots settings (`since` 2) are read by the daemon from its own environment, where the
  // variable still wins; here, a value set in daemon.env is adopted into config.json instead.
  if ((s.since ?? 1) >= 2) return null;
  if (s.daemonEnv && daemonEnvFile(env)[s.daemonEnv] === raw) return null;
  if (s.type === "bool" && s.invert) {
    // DINOBOT_NO_*: set to anything but 0/false means "no".
    const r = coerce(key, raw);
    return { value: r.ok ? !r.value : true };
  }
  const r = coerce(key, raw);
  return r.ok ? { value: r.value } : { error: r.error };
}

/**
 * One setting with where it came from. -> {key, value, source: "env NAME" | "config.json" |
 * "install.env" | "default" | null}
 */
export function resolveSetting(key, env = process.env, { log = stderrLog } = {}) {
  const s = SCHEMA[key];
  if (!s) throw new Error(`unknown setting ${key}`);
  const legacy = legacyValue(key, env);
  if (legacy) {
    warnOnce(s.env, key, env, log);
    if ("value" in legacy) return { key, value: legacy.value, source: `env ${s.env}` };
    log(`${PRODUCT_ID}: ignoring ${s.env}: ${legacy.error}`);
  }
  const cfg = readConfig(env);
  if (key in cfg.values) return { key, value: cfg.values[key], source: "config.json" };
  const saved = Object.entries(INSTALL_ENV_KEYS).find(([, k]) => k === key)?.[0];
  if (saved && env.HOME) {
    const v = readInstallEnv(installEnvPath(env.HOME))[saved];
    if (v) {
      const r = coerce(key, v);
      if (r.ok) return { key, value: r.value, source: "install.env" };
    }
  }
  return { key, value: s.default, source: s.default === undefined ? null : "default" };
}

/** One typed setting (see the top of this file for the order). */
export function setting(key, env = process.env, opts = {}) {
  return resolveSetting(key, env, opts).value;
}

/** Every setting with its value and source (`dinobot config show`). */
export function allSettings(env = process.env, opts = {}) {
  return Object.keys(SCHEMA).map((k) => resolveSetting(k, env, opts));
}

/**
 * Merges `values` ({"a.b": v}, already typed) into config.json. Keys set to null are removed.
 * Writes only on a change. -> the keys that changed.
 */
export function writeConfig(env, values, path = configPath(env)) {
  const cur = readConfig(env, path);
  if (cur.errors.length && cur.exists && !Object.keys(cur.doc ?? {}).length) throw new Error(`${path}: ${cur.errors.join("; ")}`);
  const flat = Object.fromEntries(flatten(cur.doc ?? {}));
  const changed = [];
  for (const [k, v] of Object.entries(values)) {
    if (!(k in SCHEMA)) throw new Error(`unknown setting "${k}"`);
    if (v === null || v === undefined) {
      if (k in flat) {
        delete flat[k];
        changed.push(k);
      }
      continue;
    }
    const r = coerce(k, v, { fromString: false });
    if (!r.ok) throw new Error(r.error);
    if (JSON.stringify(flat[k]) !== JSON.stringify(r.value)) {
      flat[k] = r.value;
      changed.push(k);
    }
  }
  if (!changed.length && cur.exists) return [];
  delete flat.version;
  const doc = { version: CONFIG_VERSION, ...unflatten(flat) };
  writeFileAtomic(path, `${JSON.stringify(doc, null, 2)}\n`, 0o600);
  cache.delete(path);
  return changed;
}

/**
 * An answers file (install.sh --answers-file / dinobot setup --answers-file): a JSON document in
 * config.json's shape, with only the keys marked `answer`. -> {values} or throws with every problem.
 */
export function readAnswersFile(path) {
  let doc;
  try {
    doc = JSON.parse(readFileSync(path, "utf8"));
  } catch (e) {
    throw new Error(`answers file ${path}: ${existsSync(path) ? `not valid JSON (${e.message})` : "not found"}`);
  }
  const { values, errors } = validateConfig(doc, { answersOnly: true });
  if (errors.length) throw new Error(`answers file ${path}:\n  ${errors.join("\n  ")}`);
  return values;
}

// ------------------------------------------------------------------ daemon.env (generated)

/**
 * daemon.env's first line once it is generated from config.json. A file without it is from before
 * R15: its hand-typed settings are adopted into config.json once (adoptDaemonEnvSettings), never again
 * (or `config unset` would bring an old value back from the file).
 */
export const daemonEnvHeader = () => `# Generated from config.json (${DAEMON_ENV_GEN}) by ${PRODUCT_ID}: change settings with \`${PRODUCT_ID} config set\` (docs/config.md).`;
export const daemonEnvGenerated = (text) => String(text ?? "").startsWith("# Generated from config.json");
/** The generation of a daemon.env: 0 = hand-made (before R15), 1 = R15 (no number), else the number. */
export function daemonEnvGeneration(text) {
  const m = /^# Generated from config\.json(?: \((\d+)\))?/.exec(String(text ?? ""));
  return m ? Number(m[1] ?? 1) : 0;
}

/** The daemon.env lines that come from config (schema `daemonEnv`). `userspace`: listen plan. */
export function daemonEnvFromConfig(env = process.env, { userspace = false, log } = {}) {
  const out = {};
  for (const [key, s] of Object.entries(SCHEMA)) {
    if (!s.daemonEnv) continue;
    if (s.whenSet) {
      const r = resolveSetting(key, env, { log });
      if (r.source === "default" || r.source === null) continue;
      out[s.daemonEnv] = typeof r.value === "boolean" ? (r.value ? "1" : "0") : Array.isArray(r.value) ? r.value.join(",") : String(r.value);
      continue;
    }
    const v = setting(key, env, { log });
    if (key === "engines.pi.useMyModels") {
      // The followed pi folder (pi-follow.mjs), for the model picker's Scoped list; unset when off.
      if (v === true) out[s.daemonEnv] = resolvePath(setting("engines.pi.myDir", env, { log }) || join(env.HOME || homedir(), ".pi", "agent"));
      continue;
    }
    if (key === "daemon.trustLoopback") {
      const t = v === "auto" ? (userspace ? "false" : null) : v;
      if (t !== null) out[s.daemonEnv] = t;
      continue;
    }
    if (v !== undefined) out[s.daemonEnv] = String(v);
  }
  return out;
}

/**
 * Settings typed into daemon.env by hand move into config.json, so the generated daemon.env keeps
 * them: from a file older than R15 every daemon.env setting (e.g. DINOBOT_CC_RUNTIME=tui, the Claude
 * Code rollback), once; from any file, the settings newer than R15's generation (`since` 2: e.g.
 * DINOBOT_AUTO_RESUME=0, a rollback flag set in daemon.env the documented way before they were in
 * config). Never overwrites a key config.json already has; a default is not adopted. -> keys adopted
 */
export function adoptDaemonEnvSettings(env, envFileText) {
  if (!envFileText) return [];
  const gen = daemonEnvGeneration(envFileText);
  const denv = readEnvFileText(envFileText);
  const cfg = readConfig(env);
  const adopt = {};
  for (const [key, s] of Object.entries(SCHEMA)) {
    if (!s.daemonEnv || key in cfg.values || denv[s.daemonEnv] === undefined) continue;
    if (gen > 0 && (s.since ?? 1) <= 1) continue; // R15's keys: generated from config since then
    if (key === "daemon.trustLoopback" || key === "engines.pi.useMyModels") continue; // derived from the listen plan, not a choice
    const r = coerce(key, denv[s.daemonEnv]);
    if (r.ok && r.value !== s.default) adopt[key] = r.value;
  }
  return Object.keys(adopt).length ? writeConfig(env, adopt) : [];
}

/** The install.env values (env-style names) as resolved now: what setup and update save there. */
export function installEnvValues(env = process.env, opts = {}) {
  const out = {};
  for (const [name, key] of Object.entries(INSTALL_ENV_KEYS)) {
    const v = setting(key, env, opts);
    if (v !== undefined && v !== null) out[name] = String(v);
  }
  return out;
}

/** Every legacy variable set in `env` (for `dinobot config show` / doctor), not counting ones inherited from daemon.env. */
export function legacyEnvSet(env = process.env) {
  const denv = daemonEnvFile(env);
  return Object.entries(LEGACY_ENV)
    .filter(([name, key]) => env[name] !== undefined && env[name] !== "" && (SCHEMA[key].since ?? 1) < 2 && !(SCHEMA[key].daemonEnv && denv[SCHEMA[key].daemonEnv] === env[name]))
    .map(([name, key]) => ({ name, key }));
}
