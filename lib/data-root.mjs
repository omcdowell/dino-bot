// The one place that says where DinoBot keeps the user's data (DINOBOT_HOME layout).
// Plain ESM, no dependencies. plugins/bots/server/data-root.mjs is a byte-identical copy (the bots
// plugin is installed beside the installer, not inside it); test/data-migrate.test.mjs fails on drift.
//
//   DINOBOT_HOME/            default ~/.dinobot
//     config.json            retention settings (more to come)
//     secrets/               0700: the daemon's keys, password hash and tokens (SECRET_FILES, 0600;
//                            before: in paseo/, left there as symlinks for one release), git tokens
//     data/bots/<bot>/       bot workspaces (before: ~/bots/<bot>; ~/bots is a symlink for one release)
//     data/chats/<id>/       log.jsonl (normalised chat log, the daemon writes it) + meta.json
//     data/ledger/           usage-<yyyy-mm>.jsonl: the one usage ledger (tokens and cost)
//     data/media/ engines/
//     data/migration.json    what `dinobot data migrate` did (read by --undo)
//     README.md              the layout, for people (lib/data-commands.mjs writes it)
//     index.sqlite           derived index; `dinobot data reindex` rebuilds it from the files
//     exports/               archives made from the phone (`dinobot data export` writes to the cwd)
//     logs/  cache/
import { lstatSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

/** DINOBOT_HOME (default ~/.dinobot). */
export function dinobotHome(env = process.env) {
  return resolve(env.DINOBOT_HOME || join(env.HOME || homedir(), ".dinobot"));
}

/** Every data path, from one root. */
export function dataPaths(env = process.env, root = dinobotHome(env)) {
  const home = env.HOME || homedir();
  const data = join(root, "data");
  return {
    root,
    config: join(root, "config.json"),
    readme: join(root, "README.md"),
    index: join(root, "index.sqlite"),
    exports: join(root, "exports"),
    secrets: join(root, "secrets"),
    logs: join(root, "logs"),
    cache: join(root, "cache"),
    data,
    bots: join(data, "bots"),
    chats: join(data, "chats"),
    ledger: join(data, "ledger"),
    media: join(data, "media"),
    engines: join(data, "engines"),
    migration: join(data, "migration.json"),
    /** Where bots lived before (a symlink to `bots` for one release after the migration). */
    legacyBots: join(home, "bots"),
  };
}

const isRealDir = (p) => {
  try {
    return lstatSync(p).isDirectory();
  } catch {
    return false;
  }
};
const exists = (p) => {
  try {
    lstatSync(p);
    return true;
  } catch {
    return false;
  }
};

/** A path with its symlinks resolved (as given when it does not exist). */
export function realDir(p) {
  try {
    return realpathSync(p);
  } catch {
    return resolve(p);
  }
}

/** Both name the same folder (through symlinks such as the old ~/bots). */
export function sameDir(a, b) {
  return realDir(a) === realDir(b);
}

/**
 * The bots root. PASEO_BOTS_ROOT (the daemon's env) wins, with symlinks resolved, so the old
 * ~/bots and DINOBOT_HOME/data/bots compare equal. Else DINOBOT_HOME/data/bots, unless only the old
 * ~/bots exists (an install not migrated yet).
 */
export function botsRoot(env = process.env, root = dinobotHome(env)) {
  const set = env.PASEO_BOTS_ROOT?.trim();
  if (set) return realDir(set);
  const p = dataPaths(env, root);
  if (!exists(p.bots) && isRealDir(p.legacyBots)) return p.legacyBots;
  return p.bots;
}

/**
 * The daemon's secret files. `dinobot data migrate` moves them from PASEO_HOME into secrets/ and
 * leaves a symlink at each old path for one release. The daemon finds them through
 * PASEO_SECRETS_DIR (daemon.env); paseo/packages/server/src/server/secret-files.ts keeps the same list.
 */
export const SECRET_FILES = [
  "daemon-keypair.json",
  "daemon-password-hash",
  "session-tokens.json",
  "revoked-devices.json",
  "pairing-ticket-key",
  "pairing-tickets-used.json",
  "local-credential",
  "push-tokens.json",
];

/**
 * Where one secret file is read (same rule as the daemon): in `secretsDir` when it is there or
 * the old copy in `paseoHome` is gone, else the old copy (not migrated yet).
 */
export function secretFile(paseoHome, name, secretsDir = null) {
  const legacy = join(paseoHome, name);
  if (secretsDir) {
    const target = join(secretsDir, name);
    let old = null;
    try {
      old = lstatSync(legacy);
    } catch {}
    return !exists(target) && old?.isFile() ? legacy : target;
  }
  return realDir(legacy);
}
