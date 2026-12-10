// `dinobot data migrate [--undo]`: bot workspaces from ~/bots to DINOBOT_HOME/data/bots, with ~/bots
// left as a symlink for one release. Also run before every daemon start (`--on-start`, from the
// paseo wrapper), with log rotation and media retention (prune; off unless retention.mediaDays is set).
//
// Every step is idempotent and checks before it acts, so a second run changes nothing and a run
// cut short is finished by the next one. --undo reverses each step; on an install not used in
// between it restores the old layout byte for byte (test/data-migrate.test.mjs).
//
// Steps:
//  1. move ~/bots to data/bots (one rename; refused across file systems), symlink ~/bots to it;
//  2. rewrite the old path in the daemon's records (agents, projects, schedules, creations: JSON
//     text, `"<old>/…` and `"<old>"` only) and PASEO_BOTS_ROOT in daemon.env;
//  3. Claude Code keys its transcripts by working folder: for each bot's claude-config/projects
//     entry under the old path, a symlink under the new path's key (same folder, history kept);
//  4. (migrateSecrets, apart from the bots move) the daemon's secret files from PASEO_HOME into
//     DINOBOT_HOME/secrets (0700 folder, 0600 files), a symlink at each old path for one release,
//     and PASEO_SECRETS_DIR in daemon.env. A plain file at an old path (written by an older daemon,
//     after a rollback) is newer than the moved copy and replaces it.
import { chmodSync, closeSync, existsSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readlinkSync, renameSync, rmdirSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { dataPaths, realDir, SECRET_FILES } from "./data-root.mjs";

const RECORD_DIRS = ["agents", "projects", "schedules", "creations"];
const CLAUDE_KEY_MAX = 200; // Claude Code hashes longer keys; those are left alone

/** Claude Code's projects/ folder name for a working folder. */
export const claudeKey = (dir) => dir.replace(/[^a-zA-Z0-9]/g, "-");

const lexists = (p) => {
  try {
    lstatSync(p);
    return true;
  } catch {
    return false;
  }
};
const isLink = (p) => {
  try {
    return lstatSync(p).isSymbolicLink();
  } catch {
    return false;
  }
};
const isDir = (p) => {
  try {
    return lstatSync(p).isDirectory();
  } catch {
    return false;
  }
};

function* walkJson(dir, depth = 0) {
  if (depth > 4) return;
  let names = [];
  try {
    names = readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const d of names) {
    const p = join(dir, d.name);
    if (d.isDirectory()) yield* walkJson(p, depth + 1);
    else if (d.isFile() && d.name.endsWith(".json")) yield p;
  }
}

/** Files that may name the bots folder: the daemon's records and its env file. */
function recordFiles(L) {
  const out = [];
  for (const d of RECORD_DIRS) out.push(...walkJson(join(L.paseoHome, d)));
  if (existsSync(L.envFile)) out.push(L.envFile);
  return out;
}

/** Replaces `from` by `to` where it is a whole path (JSON string start, or the env line). */
export function rewritePaths(text, from, to, { env = false } = {}) {
  if (env) return text.replace(new RegExp(`^(PASEO_BOTS_ROOT=)${escape(from)}(/?)$`, "m"), `$1${to}$2`);
  const quoted = JSON.stringify(from).slice(0, -1); // `"<from>` with JSON escapes
  const qto = JSON.stringify(to).slice(0, -1);
  return text.split(`${quoted}/`).join(`${qto}/`).split(`${quoted}"`).join(`${qto}"`);
}
const escape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Writes `text` over `path` keeping its mode (tmp + rename). */
function rewriteFile(path, text) {
  const mode = statSync(path).mode & 0o777;
  const tmp = `${path}.tmp-migrate-${process.pid}`;
  writeFileSync(tmp, text, { mode });
  chmodSync(tmp, mode);
  renameSync(tmp, path);
}

function rewriteAll(L, from, to, done) {
  for (const f of recordFiles(L)) {
    const text = readFileSync(f, "utf8");
    const next = rewritePaths(text, from, to, { env: f === L.envFile });
    if (next !== text) {
      rewriteFile(f, next);
      done(`rewrote ${relative(L.root, f)}`);
    }
  }
}

/** Each bot's Claude Code projects folder (data/bots/.cc/<bot>/claude-config/projects). */
function claudeProjectDirs(botsDir) {
  const cc = join(botsDir, ".cc");
  let bots = [];
  try {
    bots = readdirSync(cc);
  } catch {
    return [];
  }
  return bots.map((b) => join(cc, b, "claude-config", "projects")).filter(isDir);
}

/** Pairs [oldKeyName, newKeyName] for entries under the old folder's key. */
function claudePairs(projects, from, to) {
  const oldKey = claudeKey(from);
  const newKey = claudeKey(to);
  const out = [];
  for (const name of readdirSync(projects)) {
    if (name !== oldKey && !name.startsWith(`${oldKey}-`)) continue;
    const next = newKey + name.slice(oldKey.length);
    if (next.length > CLAUDE_KEY_MAX || isLink(join(projects, name))) continue;
    out.push([name, next]);
  }
  return out;
}

function readState(P) {
  try {
    return JSON.parse(readFileSync(P.migration, "utf8"));
  } catch {
    return null;
  }
}

/**
 * What to do: "none" (nothing to move: no ~/bots, or already done), "migrate", or "custom" (a
 * PASEO_BOTS_ROOT outside ~/bots and DINOBOT_HOME: the user chose it; left alone).
 */
export function migrationStatus(L, env = process.env) {
  const P = dataPaths({ ...env, HOME: L.home }, L.root);
  const daemonBots = readEnv(L.envFile).PASEO_BOTS_ROOT;
  if (daemonBots && ![P.legacyBots, P.bots].some((p) => resolve(p) === resolve(daemonBots))) return { action: "custom", P, detail: daemonBots };
  const linked = isLink(P.legacyBots) && realDir(P.legacyBots) === realDir(P.bots);
  if (isDir(P.legacyBots) && !lexists(P.bots)) return { action: "migrate", P };
  if (isDir(P.legacyBots) && lexists(P.bots)) return { action: "conflict", P, detail: `both ${P.legacyBots} and ${P.bots} exist` };
  // Moved: finish anything a cut-short run left (symlink, records, Claude keys).
  if (lexists(P.bots) && (readState(P) || linked)) return { action: pending(L, P) ? "migrate" : "none", P };
  return { action: "none", P };
}

function pending(L, P) {
  if (!lexists(P.legacyBots)) return true;
  if (!readState(P)) return true;
  for (const f of recordFiles(L)) {
    const t = readFileSync(f, "utf8");
    if (rewritePaths(t, P.legacyBots, P.bots, { env: f === L.envFile }) !== t) return true;
  }
  for (const projects of claudeProjectDirs(P.bots)) {
    for (const [, next] of claudePairs(projects, P.legacyBots, P.bots)) if (!lexists(join(projects, next))) return true;
  }
  return false;
}

function readEnv(path) {
  const out = {};
  try {
    for (const line of readFileSync(path, "utf8").split("\n")) {
      const m = /^([A-Z0-9_]+)=(.*)$/.exec(line);
      if (m) out[m[1]] = m[2];
    }
  } catch {}
  return out;
}

/** Runs the migration. Returns { ok, changed: [lines], status }. */
export function migrate(L, { env = process.env, log = () => {} } = {}) {
  const st = migrationStatus(L, env);
  const changed = [];
  const done = (s) => {
    changed.push(s);
    log(s);
  };
  if (st.action === "custom") return { ok: true, changed, status: `bots folder ${st.detail} is your own choice (PASEO_BOTS_ROOT); left where it is` };
  if (st.action === "conflict") return { ok: false, changed, status: `cannot migrate: ${st.detail}; move one aside and run again` };
  if (st.action === "none") return { ok: true, changed, status: "nothing to migrate" };
  const { P } = st;
  const from = P.legacyBots;
  const to = P.bots;
  if (!lexists(to)) {
    mkdirSync(P.data, { recursive: true, mode: 0o700 });
    try {
      renameSync(from, to);
    } catch (e) {
      if (e.code === "EXDEV") return { ok: false, changed, status: `cannot migrate: ${from} and ${to} are on different disks; set DINOBOT_HOME beside it or move it by hand` };
      throw e;
    }
    done(`moved ${from} -> ${to}`);
  }
  if (!lexists(from)) {
    symlinkSync(to, from);
    done(`linked ${from} -> ${to}`);
  }
  rewriteAll(L, from, to, done);
  for (const projects of claudeProjectDirs(to)) {
    for (const [name, next] of claudePairs(projects, from, to)) {
      if (lexists(join(projects, next))) continue;
      symlinkSync(name, join(projects, next));
      done(`linked Claude history ${relative(to, join(projects, next))}`);
    }
  }
  if (!readState(P)) {
    writeFileSync(P.migration, `${JSON.stringify({ version: 1, from, to, migratedAt: new Date().toISOString() }, null, 2)}\n`, { mode: 0o600 });
    done(`wrote ${relative(L.root, P.migration)}`);
  }
  return { ok: true, changed, status: "migrated" };
}

/** Puts the old layout back (bots in ~/bots, old paths in the records). */
export function undoMigration(L, { env = process.env, log = () => {} } = {}) {
  const P = dataPaths({ ...env, HOME: L.home }, L.root);
  const changed = [];
  const done = (s) => {
    changed.push(s);
    log(s);
  };
  const state = readState(P);
  const from = state?.from ?? P.legacyBots;
  const to = state?.to ?? P.bots;
  if (!isDir(to)) return { ok: true, changed, status: "nothing to undo (no migrated bots folder)" };
  if (lexists(from) && !isLink(from)) return { ok: false, changed, status: `cannot undo: ${from} exists and is not the migration's symlink` };
  for (const projects of claudeProjectDirs(to)) {
    const newKey = claudeKey(to);
    for (const name of readdirSync(projects)) {
      const p = join(projects, name);
      if (!isLink(p) || (name !== newKey && !name.startsWith(`${newKey}-`))) continue;
      if (readlinkSync(p) !== claudeKey(from) + name.slice(newKey.length)) continue;
      unlinkSync(p);
      done(`removed Claude history link ${relative(to, p)}`);
    }
  }
  rewriteAll(L, to, from, done);
  if (isLink(from)) {
    unlinkSync(from);
    done(`removed link ${from}`);
  }
  if (state) {
    rmSync(P.migration);
    done(`removed ${relative(L.root, P.migration)}`);
  }
  renameSync(to, from);
  done(`moved ${to} -> ${from}`);
  try {
    rmdirSync(P.data); // only when empty: nothing else lives there yet
    done(`removed empty ${P.data}`);
  } catch {}
  return { ok: true, changed, status: "undone" };
}

// ------------------------------------------------------------------ secrets/

const SECRETS_ENV = "PASEO_SECRETS_DIR";

function setEnvLine(path, key, value) {
  const text = readFileSync(path, "utf8");
  const lines = text.split("\n");
  const i = lines.findIndex((l) => l.startsWith(`${key}=`));
  if (value === null) {
    if (i < 0) return false;
    lines.splice(i, 1);
  } else if (i >= 0) {
    if (lines[i] === `${key}=${value}`) return false;
    lines[i] = `${key}=${value}`;
  } else {
    const end = lines.length && lines[lines.length - 1] === "" ? lines.length - 1 : lines.length;
    lines.splice(end, 0, `${key}=${value}`);
  }
  rewriteFile(path, lines.join("\n"));
  return true;
}

const modeOf = (p) => statSync(p).mode & 0o777;

/**
 * Moves the daemon's secret files into DINOBOT_HOME/secrets (see step 4 above). Idempotent: a
 * second run changes nothing. Returns { ok, changed, status }.
 */
export function migrateSecrets(L, { log = () => {} } = {}) {
  const changed = [];
  const done = (s) => {
    changed.push(s);
    log(s);
  };
  const dir = join(L.root, "secrets");
  const present = SECRET_FILES.some((n) => lexists(join(L.paseoHome, n)) || lexists(join(dir, n)));
  if (!present && !existsSync(L.envFile)) return { ok: true, changed, status: "no secrets to move" };
  if (!isDir(dir)) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    done(`made ${relative(L.root, dir)}`);
  }
  if (modeOf(dir) !== 0o700) {
    chmodSync(dir, 0o700);
    done(`made ${relative(L.root, dir)} private (0700)`);
  }
  for (const name of SECRET_FILES) {
    const old = join(L.paseoHome, name);
    const target = join(dir, name);
    const st = (() => {
      try {
        return lstatSync(old);
      } catch {
        return null;
      }
    })();
    if (st?.isFile()) {
      renameSync(old, target); // same file system (both under DINOBOT_HOME); replaces an older copy
      done(`moved ${relative(L.root, old)} -> ${relative(L.root, target)}`);
    }
    if (!lexists(target)) continue;
    if (modeOf(target) !== 0o600) {
      chmodSync(target, 0o600);
      done(`made ${relative(L.root, target)} private (0600)`);
    }
    if (!lexists(old) && isDir(L.paseoHome)) {
      symlinkSync(relative(L.paseoHome, target), old); // relative: survives moving DINOBOT_HOME
      done(`linked ${relative(L.root, old)} -> ${relative(L.root, target)}`);
    }
  }
  if (existsSync(L.envFile) && setEnvLine(L.envFile, SECRETS_ENV, dir)) done(`set ${SECRETS_ENV} in ${relative(L.root, L.envFile)}`);
  return { ok: true, changed, status: changed.length ? "secrets moved" : "secrets already in place" };
}

/** Puts the secret files back in PASEO_HOME (only where the old path is the migration's symlink). */
export function undoSecrets(L, { log = () => {} } = {}) {
  const changed = [];
  const done = (s) => {
    changed.push(s);
    log(s);
  };
  const dir = join(L.root, "secrets");
  if (existsSync(L.envFile) && setEnvLine(L.envFile, SECRETS_ENV, null)) done(`removed ${SECRETS_ENV} from ${relative(L.root, L.envFile)}`);
  for (const name of SECRET_FILES) {
    const old = join(L.paseoHome, name);
    const target = join(dir, name);
    if (!lexists(target)) continue;
    if (isLink(old) && resolve(L.paseoHome, readlinkSync(old)) === target) {
      unlinkSync(old);
    } else if (lexists(old)) {
      continue; // a plain file there is newer (an older daemon wrote it): keep it
    }
    renameSync(target, old);
    done(`moved ${relative(L.root, target)} -> ${relative(L.root, old)}`);
  }
  return { ok: true, changed, status: "secrets back in place" };
}

// ------------------------------------------------------------------ housekeeping (each start)

const DAY = 86_400_000;

/**
 * DINOBOT_HOME/config.json `retention` (days; 0 = keep forever). Media is kept forever unless the user
 * sets `retention.mediaDays` to a positive number; dated daemon logs go after 14 days.
 */
export function retention(L) {
  let cfg = {};
  try {
    cfg = JSON.parse(readFileSync(join(L.root, "config.json"), "utf8"))?.retention ?? {};
  } catch {}
  const days = (v, d) => (Number.isFinite(v) && v >= 0 ? v : d);
  return { mediaDays: days(cfg.mediaDays, 0), logDays: days(cfg.logDays, 14) };
}

const DATED_LOG = /^(\d{8}-\d{4}-\d{2}-daemon|daemon-\d{8}-\d{4,6})\.log$/;
const ROTATE_BYTES = 10 * 1024 * 1024;

/**
 * Log rotation: a daemon.log over 10 MB becomes daemon-<date>.log (before the daemon opens it);
 * dated logs older than logDays go.
 */
export function rotateLogs(L, { now = Date.now(), log = () => {} } = {}) {
  const { logDays } = retention(L);
  const out = [];
  for (const dir of [L.paseoHome, L.logs]) {
    const cur = join(dir, "daemon.log");
    try {
      if (statSync(cur).size > ROTATE_BYTES) {
        const stamp = new Date(now).toISOString().replace(/[-:]/g, "").replace("T", "-").slice(0, 13);
        renameSync(cur, join(dir, `daemon-${stamp}.log`));
        closeSync(openSync(cur, "a", 0o600));
        out.push(`rotated ${relative(L.root, cur)}`);
      }
    } catch {}
    if (!logDays) continue;
    let names = [];
    try {
      names = readdirSync(dir);
    } catch {}
    for (const n of names) {
      if (!DATED_LOG.test(n)) continue;
      const p = join(dir, n);
      try {
        if (now - statSync(p).mtimeMs > logDays * DAY) {
          rmSync(p);
          out.push(`removed old log ${relative(L.root, p)}`);
        }
      } catch {}
    }
  }
  out.forEach((s) => log(s));
  return out;
}

const IMAGE = /^[0-9a-f]{64}\.[a-z0-9]+$/;
const FULL = /^[0-9a-f]{64}-full\.jpg$/;

/**
 * Media retention, off unless config.json sets `retention.mediaDays` > 0: then chat image originals
 * (and their full-size JPEG copies) and uploads older than mediaDays go. Thumbnails, ThumbHash
 * sidecars and the chat-width display copies always stay.
 */
export function pruneMedia(L, { now = Date.now(), log = () => {} } = {}) {
  const { mediaDays } = retention(L);
  const out = [];
  if (!mediaDays) return out;
  const old = (p) => now - lstatSync(p).mtimeMs > mediaDays * DAY;
  const images = join(L.paseoHome, "chat-images");
  const candidates = [];
  const list = (d) => {
    try {
      return readdirSync(d);
    } catch {
      return [];
    }
  };
  for (const n of list(images)) if (IMAGE.test(n)) candidates.push(join(images, n));
  for (const n of list(join(images, "thumbs"))) if (FULL.test(n)) candidates.push(join(images, "thumbs", n));
  for (const n of list(join(L.paseoHome, "uploads"))) candidates.push(join(L.paseoHome, "uploads", n));
  for (const p of candidates) {
    try {
      if (!old(p)) continue;
      rmSync(p, { recursive: true, force: true });
      out.push(`removed media older than ${mediaDays} days: ${relative(L.root, p)}`);
    } catch {}
  }
  out.forEach((s) => log(s));
  return out;
}

/** What the daemon runs before it starts. Never throws: a failed step must not stop the daemon. */
export function onStart(L, { env = process.env, log = () => {} } = {}) {
  const lines = [];
  const say = (s) => {
    lines.push(s);
    log(s);
  };
  for (const step of [() => migrate(L, { env, log: say }), () => migrateSecrets(L, { log: say }), () => rotateLogs(L, { log: say }), () => pruneMedia(L, { log: say })]) {
    try {
      const r = step();
      if (r && r.ok === false) say(r.status);
    } catch (e) {
      say(`data housekeeping: ${e.message}`);
    }
  }
  return lines;
}


// ------------------------------------------------------------------ the command

/** After --undo the daemon must not migrate again at its next start; `dinobot data migrate` lifts it. */
export const holdFile = (L) => join(L.root, "data-migrate.hold");

/** The daemon's pid when it runs (PASEO_HOME/paseo.pid and the process is alive). */
export function daemonPid(L) {
  try {
    const { pid } = JSON.parse(readFileSync(join(L.paseoHome, "paseo.pid"), "utf8"));
    process.kill(pid, 0);
    return pid;
  } catch (e) {
    return e?.code === "EPERM" ? -1 : null;
  }
}

/**
 * `dinobot data migrate [--undo] [--on-start]`. --on-start: what the daemon wrapper runs before the
 * daemon starts (migration unless held, log rotation, media retention; never fails the start).
 */
export function dataCommand(L, args, { env = process.env, print = (s) => process.stdout.write(`${s}\n`), product = "dinobot" } = {}) {
  const [, sub] = args._;
  if (sub !== "migrate") {
    print(`Usage: ${product} data migrate [--undo]`);
    return { ok: sub === undefined || sub === "help" };
  }
  if (args["on-start"]) {
    if (existsSync(holdFile(L))) {
      rotateLogs(L, { log: print });
      pruneMedia(L, { log: print });
      return { ok: true };
    }
    onStart(L, { env, log: print });
    return { ok: true };
  }
  if (daemonPid(L)) {
    print(`The ${product} daemon is running. Stop it first: ${product} stop && ${product} data migrate${args.undo ? " --undo" : ""} && ${product} start`);
    return { ok: false };
  }
  const r = args.undo ? undoMigration(L, { env, log: print }) : migrate(L, { env, log: print });
  if (r.ok) {
    const s = args.undo ? undoSecrets(L, { log: print }) : migrateSecrets(L, { log: print });
    r.changed.push(...s.changed);
    if (r.status.startsWith("nothing") && s.changed.length) r.status = s.status;
  }
  if (r.ok && args.undo) writeFileSync(holdFile(L), "Written by `data migrate --undo`: the daemon keeps the old ~/bots layout. `data migrate` removes this file.\n", { mode: 0o600 });
  if (r.ok && !args.undo) rmSync(holdFile(L), { force: true });
  print(r.changed.length ? `${r.status} (${r.changed.length} change${r.changed.length === 1 ? "" : "s"})` : `${r.status}; nothing changed`);
  return r;
}
