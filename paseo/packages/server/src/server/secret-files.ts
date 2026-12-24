import { existsSync, lstatSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { ensurePrivateDirectory } from "./private-files.js";
import path from "node:path";

/**
 * Where the daemon keeps its secret files (keys, password hash, tokens).
 *
 * PASEO_SECRETS_DIR names a folder of its own (DinoBot: DINOBOT_HOME/secrets, mode 0700). Unset,
 * the files stay in PASEO_HOME, as in upstream Paseo. When a file has been moved and its old path in
 * PASEO_HOME is a symlink to it, the symlink's target is used, so a process without the variable
 * reads and writes the real file instead of replacing the link with a plain file.
 */
export const SECRET_FILE_NAMES = [
  "daemon-keypair.json",
  "daemon-password-hash",
  "session-tokens.json",
  "revoked-devices.json",
  "pairing-ticket-key",
  "pairing-tickets-used.json",
  "local-credential",
  "push-tokens.json",
] as const;

export type SecretFileName = (typeof SECRET_FILE_NAMES)[number];

type Env = Readonly<Record<string, string | undefined>>;

function lstatOrNull(p: string) {
  try {
    return lstatSync(p);
  } catch {
    return null;
  }
}

/** The secrets folder: PASEO_SECRETS_DIR, else PASEO_HOME. */
export function secretsDirectory(paseoHome: string, env: Env = process.env): string {
  const set = env.PASEO_SECRETS_DIR?.trim();
  return set ? path.resolve(set) : paseoHome;
}

/** The path to read and write one secret file. */
export function secretFilePath(
  paseoHome: string,
  name: SecretFileName,
  env: Env = process.env,
): string {
  const legacy = path.join(paseoHome, name);
  const set = env.PASEO_SECRETS_DIR?.trim();
  const old = lstatOrNull(legacy);
  if (set) {
    const target = path.join(path.resolve(set), name);
    // Not moved yet (the next `data migrate` moves it): keep using the file where it is.
    if (!lstatOrNull(target) && old?.isFile()) return legacy;
    try {
      ensurePrivateDirectory(path.dirname(target));
    } catch {
      // Reported by the read or write that follows.
    }
    return target;
  }
  if (old?.isSymbolicLink()) {
    try {
      return realpathSync(legacy);
    } catch {
      // A dangling link: treated as the old plain path.
    }
  }
  return legacy;
}

/** In a secrets folder outside PASEO_HOME: the PASEO_HOME it belongs to. */
const OWNER_FILE = "owner-home";

/**
 * Binds a secrets folder outside PASEO_HOME to that home; call before the daemon reads or writes a
 * secret. The folder holds one daemon's identity (key, password hash, tokens), so a daemon with
 * another home (a test that inherited PASEO_SECRETS_DIR) must not start on it: this throws.
 * A folder whose home no longer exists (moved, or a deleted throwaway) goes to the next daemon.
 */
export function claimSecretsDirectory(paseoHome: string, env: Env = process.env): void {
  const folder = env.PASEO_SECRETS_DIR?.trim()
    ? secretsDirectory(paseoHome, env)
    : path.dirname(secretFilePath(paseoHome, "daemon-keypair.json", env));
  if (path.resolve(folder) === path.resolve(paseoHome)) return;
  ensurePrivateDirectory(folder);
  ensurePrivateDirectory(paseoHome);
  const home = realpathSync(paseoHome);
  if (realpathSync(folder) === home) return;

  const marker = path.join(folder, OWNER_FILE);
  const owner = existsSync(marker) ? readFileSync(marker, "utf8").trim() : "";
  const ownerHome = owner && existsSync(owner) ? realpathSync(owner) : null;
  if (ownerHome === home) return;
  if (ownerHome) {
    throw new Error(
      `The secrets folder ${folder} belongs to the daemon of ${ownerHome}, not ${home}. ` +
        `Unset PASEO_SECRETS_DIR, or give this daemon a folder of its own. ` +
        `If the folder really is this daemon's, delete ${marker}.`,
    );
  }
  // Secrets from before the owner was recorded: a home that has never run a daemon did not write them.
  if (
    !owner &&
    existsSync(path.join(folder, "daemon-keypair.json")) &&
    !existsSync(path.join(home, "server-id"))
  ) {
    throw new Error(
      `The secrets folder ${folder} already holds another daemon's secrets, and ${home} is new. ` +
        `Unset PASEO_SECRETS_DIR, or give this daemon a folder of its own. ` +
        `If the folder really is this daemon's, write ${home} into ${marker}.`,
    );
  }
  rmSync(marker, { force: true });
  // "wx": of two daemons claiming at the same moment, one fails.
  writeFileSync(marker, `${home}\n`, { mode: 0o600, flag: "wx" });
}
