// Saved install settings: ~/.config/dinobot/install.env (mode 600), outside ~/.dinobot so they
// survive a plain `dinobot uninstall` and a reinstall (shared Mac: the safety stop came back after
// every uninstall, because these lived only in ~/.dinobot/bin/*). Only `uninstall --purge` deletes it.
//
//   DINOBOT_TAILNET_ADDRESS   the Tailscale address to listen on (IP[,name]), shared-Mac route A
//   DINOBOT_TAILSCALE_BIN     your own Tailscale CLI, shared-Mac route B
//   DINOBOT_TAILSCALE_SOCKET  its tailscaled socket (route B)
//   DINOBOT_PORT              the port (the one the Mac's owner allowed you)
//
// Since R15 these are the config keys network.tailnetAddress, network.tailscaleBin,
// network.tailscaleSocket and network.port (lib/config-schema.mjs): lib/settings.mjs reads this file
// as the layer under DINOBOT_HOME/config.json (it survives an uninstall; config.json may not), and
// setup and update save the resolved values here. The file keeps its env-style names, so the
// previous release (`dinobot rollback`) still reads it.
import { existsSync, readdirSync, rmdirSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { PRODUCT_ID, readEnvFile, writeFileAtomic } from "./util.mjs";

export const SAVED_KEYS = ["DINOBOT_TAILNET_ADDRESS", "DINOBOT_TAILSCALE_BIN", "DINOBOT_TAILSCALE_SOCKET", "DINOBOT_PORT"];

export const installEnvPath = (home) => join(home, ".config", PRODUCT_ID, "install.env");

/** The saved settings ({KEY: value}, only SAVED_KEYS). */
export function readInstallEnv(path) {
  const all = readEnvFile(path);
  return Object.fromEntries(SAVED_KEYS.filter((k) => all[k]).map((k) => [k, all[k]]));
}

/**
 * Which saved settings this run uses (the environment wins). The values are read where they are
 * needed (lib/settings.mjs), not copied into the environment: a copy would look like a deprecated
 * variable set by the user. -> {path, used: [keys taken from the file]}
 */
export function loadInstallEnv(env, path) {
  const saved = readInstallEnv(path);
  return { path, used: Object.keys(saved).filter((k) => !env[k]) };
}

/** Saves the SAVED_KEYS set in `env` (others in the file are kept). Writes only on a change. -> keys saved, or []. */
export function saveInstallEnv(env, path) {
  const saved = readInstallEnv(path);
  const next = { ...saved };
  for (const k of SAVED_KEYS) if (env[k]) next[k] = String(env[k]).replace(/[\r\n]/g, "");
  if (SAVED_KEYS.every((k) => next[k] === saved[k])) return [];
  const text = SAVED_KEYS.filter((k) => next[k]).map((k) => `${k}=${next[k]}\n`).join("");
  writeFileAtomic(path, `# ${PRODUCT_ID} install settings (kept by uninstall; deleted by uninstall --purge)\n${text}`, 0o600);
  return SAVED_KEYS.filter((k) => next[k] !== saved[k]);
}

/** `uninstall --purge`: the file, and its folder when nothing else is in it. -> the path, or null. */
export function removeInstallEnv(path) {
  if (!existsSync(path)) return null;
  rmSync(path, { force: true });
  try {
    if (!readdirSync(dirname(path)).length) rmdirSync(dirname(path));
  } catch {}
  return path;
}
