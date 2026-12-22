// "Use my pi's models" (engines.pi.useMyModels): DinoBot's own pi dir follows the user's own pi for
// its model configuration, with the user's files as the one source (nothing is copied):
//
//   auth.json, models.json   symlinks into the user's pi dir. pi writes both in place (writeFileSync
//                            under its lock; util.mjs writeFileAtomic writes through a link too),
//                            so a sign-in or an OAuth refresh by either pi lands in the one file.
//                            DinoBot's own file is kept as <name>.own and put back on unfollow.
//   provider packages        the user's pi packages that register a model provider (pi-follow-probe
//                            asks pi), added to DinoBot's settings.json `packages` by path, extensions
//                            only (no skills, prompts or themes). Packages that register no provider
//                            (UI, tools) and the user's own extensions dir are never loaded. A package
//                            whose providers DinoBot's own packages already register is left out
//                            (DinoBot's own wins, e.g. a proxy provider). Re-resolved at each run, so
//                            a package the user adds or removes follows on the next daemon start.
//   Scoped list              enabledModels and modelThinkingLevels are read from the user's
//                            settings.json by the daemon (PASEO_PI_MODELS_DIR, written into
//                            daemon.env by settings.mjs), not copied.
//
// Kept DinoBot's own: settings.json, sessions, the skills exclusion, its other packages. The user's
// pi dir is only read here.
import { spawn } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readlinkSync, renameSync, rmSync, symlinkSync, unlinkSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { setting } from "./settings.mjs";
import { probeProviderRegistrations } from "./provider-overrides.mjs";
import { layout, readJson, writeJson } from "./util.mjs";

const PROBE = join(dirname(fileURLToPath(import.meta.url)), "pi-follow-probe.mjs");
export const FOLLOWED_FILES = ["auth.json", "models.json"];
export const FOLLOW_PROBE_TIMEOUT_MS = 30_000;

/** The setting: {enabled, userDir}. userDir defaults to the user's own pi (~/.pi/agent). */
export function piFollowSetting(L, env = process.env) {
  const enabled = setting("engines.pi.useMyModels", env) === true;
  const dir = setting("engines.pi.myDir", env);
  return { enabled, userDir: resolve(dir || L.userPiDir) };
}

const inside = (path, dir) => typeof path === "string" && (path === dir || path.startsWith(dir.endsWith(sep) ? dir : dir + sep));

function linkTarget(path) {
  try {
    return lstatSync(path).isSymbolicLink() ? resolve(dirname(path), readlinkSync(path)) : null;
  } catch {
    return null;
  }
}

/** DinoBot's pi file -> the user's (its own kept as .own). -> "linked" | "kept" | "missing" */
function linkFile(piDir, userDir, name) {
  const dest = join(piDir, name);
  const src = join(userDir, name);
  if (!existsSync(src)) return "missing";
  if (linkTarget(dest) === src) return "kept";
  let present = false;
  try {
    lstatSync(dest);
    present = true;
  } catch {}
  if (present) {
    const own = join(piDir, `${name}.own`);
    if (linkTarget(dest) !== null) unlinkSync(dest); // a link elsewhere (an older followed dir)
    else renameSync(dest, existsSync(own) ? `${own}.${Date.now()}` : own);
  }
  symlinkSync(src, dest);
  return "linked";
}

/** Undo linkFile: a link into the user's dir goes, DinoBot's own file comes back. */
function unlinkFile(piDir, userDir, name) {
  const dest = join(piDir, name);
  const target = linkTarget(dest);
  if (target === null || !inside(target, userDir)) return "kept";
  unlinkSync(dest);
  const own = join(piDir, `${name}.own`);
  if (existsSync(own)) renameSync(own, dest);
  return "restored";
}

const entrySource = (p) => (typeof p === "string" ? p : p?.source);

/** settings.json `packages` with the followed entries replaced by `followed` (first, so listed once). */
export function withFollowedPackages(packages, userDir, followed) {
  const own = (Array.isArray(packages) ? packages : []).filter((p) => !inside(entrySource(p), userDir));
  return [...followed.map((dir) => ({ source: dir, skills: [], prompts: [], themes: [] })), ...own];
}

/** Runs pi-follow-probe.mjs. -> {packages:[{source, baseDir, providers}], errors} (never throws). */
export function probeUserPackages(L, userDir, { timeoutMs = FOLLOW_PROBE_TIMEOUT_MS, node = null } = {}) {
  const piDir = join(L.app, "pi");
  if (!existsSync(piDir)) return Promise.resolve({ packages: [], errors: ["no pi pack"] });
  const bin = node ?? (existsSync(L.node) ? L.node : process.execPath);
  const scratch = mkdtempSync(join(L.root, ".pi-follow-probe-"));
  return new Promise((done) => {
    let out = "";
    let finished = false;
    const finish = (r) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      rmSync(scratch, { recursive: true, force: true });
      done(r);
    };
    const child = spawn(bin, [PROBE, piDir, userDir], { env: { ...process.env, PI_CODING_AGENT_DIR: scratch }, cwd: scratch, stdio: ["ignore", "pipe", "ignore"] });
    const timer = setTimeout(() => {
      child.kill();
      finish({ packages: [], errors: ["pi follow probe timed out"] });
    }, timeoutMs);
    child.stdout.on("data", (d) => (out += d));
    child.on("error", (e) => finish({ packages: [], errors: [String(e.message)] }));
    child.on("close", () => {
      try {
        const r = JSON.parse(out.trim().split("\n").pop() ?? "");
        finish({ packages: Array.isArray(r.packages) ? r.packages : [], errors: r.errors ?? [] });
      } catch {
        finish({ packages: [], errors: ["pi follow probe gave no answer"] });
      }
    });
  });
}

/**
 * Makes DinoBot's pi dir follow the user's (enabled) or stop following it. Idempotent; never writes
 * in the user's dir. A failed package probe keeps the packages as they were (links still apply).
 * -> {enabled, userDir, files:{name: state}, packages:[dirs] | null, skipped:[{baseDir, providers}], errors}
 */
export async function applyPiFollow(L, { enabled, userDir }, { probeUser = probeUserPackages, probeOwn = probeProviderRegistrations } = {}) {
  const piDir = L.piAgentDir;
  const out = { enabled, userDir, files: {}, packages: null, skipped: [], errors: [] };
  const settingsPath = join(piDir, "settings.json");
  if (!enabled || resolve(userDir) === resolve(piDir)) {
    for (const name of FOLLOWED_FILES) out.files[name] = unlinkFile(piDir, userDir, name);
    const settings = readJson(settingsPath, null);
    if (settings && Array.isArray(settings.packages)) {
      const packages = withFollowedPackages(settings.packages, userDir, []);
      if (packages.length !== settings.packages.length) writeJson(settingsPath, { ...settings, packages }, 0o600);
    }
    out.packages = [];
    return out;
  }
  if (!existsSync(userDir)) {
    out.errors.push(`no pi folder at ${userDir}`);
    return out;
  }
  mkdirSync(piDir, { recursive: true, mode: 0o700 });
  for (const name of FOLLOWED_FILES) out.files[name] = linkFile(piDir, userDir, name);
  const [user, own] = await Promise.all([probeUser(L, userDir), probeOwn(L)]);
  out.errors.push(...(user.errors ?? []));
  if ((user.errors ?? []).length && !(user.packages ?? []).length) return out; // keep packages as they were
  const ownProviders = new Set((own.registrations ?? []).filter((r) => !inside(r.baseDir ?? r.extensionPath, userDir)).map((r) => r.provider));
  const followed = [];
  for (const p of user.packages ?? []) {
    if (p.providers.length && p.providers.every((id) => ownProviders.has(id))) out.skipped.push({ baseDir: p.baseDir, providers: p.providers });
    else followed.push(p.baseDir);
  }
  const settings = readJson(settingsPath, {}) ?? {};
  const packages = withFollowedPackages(settings.packages, userDir, followed);
  if (JSON.stringify(packages) !== JSON.stringify(settings.packages ?? [])) writeJson(settingsPath, { ...settings, packages }, 0o600);
  out.packages = followed;
  return out;
}

/** The bots plugin's entry at daemon start (plugins/bots/server/pi-follow.ts): the setting from config.json. */
export function applyPiFollowFromEnv(env = process.env) {
  const L = layout(env);
  return applyPiFollow(L, piFollowSetting(L, env));
}
