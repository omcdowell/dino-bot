import { lstatSync, realpathSync } from "node:fs";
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
