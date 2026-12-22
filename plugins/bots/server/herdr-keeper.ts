/**
 * The keeper of a herdr server the plugin starts itself (no service manager: plain Paseo, `dinobot start`
 * without one, test and lab daemons). HT1, 22 Dec: the plugin used to start `herdr server` detached and
 * never stop it, so every throwaway daemon (Playwright's e2e daemons, labs under ~/scratch) left one
 * running for good, parent pid 1: 105 of them on one host, plus one 37 days old that had taken the real
 * `paseo-bots` session socket.
 *
 * Now the server belongs to the daemon whose plugin started it. The plugin starts this keeper
 * (`node -e HERDR_KEEPER_JS paseo-bots-herdr-keeper <owner pid> <herdr bin>`, detached, so a plugin
 * reload does not touch it); the keeper runs `herdr server` as its own child and checks the owner (the
 * daemon process that forked the plugin) every POLL_MS. When the owner is gone, however it ended (a clean
 * stop, SIGINT/SIGTERM, SIGKILL, a crash), the keeper sends the server SIGTERM (SIGKILL after
 * STOP_GRACE_MS) and exits. SIGTERM/SIGINT/SIGHUP to the keeper stop the server the same way; the server
 * exiting by itself ends the keeper. A plugin reload inside a running daemon finds the server running
 * and uses it (same owner, so it keeps living); the next daemon starts its own.
 *
 * "Gone" is `kill(pid, 0)` failing, a zombie, or (Linux) a different start time in /proc/<pid>/stat
 * (a reused pid). Plain JS in a string, not a file: Paseo evaluates the plugin as one bundle from its own
 * install, so no file next to this one can be found at run time (server/plugin-dir.ts).
 */
export const HERDR_KEEPER_TITLE = "paseo-bots-herdr-keeper";

export const HERDR_KEEPER_JS = String.raw`
"use strict";
const { spawn } = require("node:child_process");
const { readFileSync } = require("node:fs");
const POLL_MS = 500;
const STOP_GRACE_MS = 5000;
// node -e <this> <title> <owner pid> <herdr bin>: argv is [node, title, owner, bin].
const bin = process.argv[3];
const ownerPid = Number(process.argv[2]);
if (!Number.isInteger(ownerPid) || ownerPid <= 1 || !bin) {
  process.stderr.write("usage: node -e <keeper> ${HERDR_KEEPER_TITLE} <owner pid> <herdr bin>\n");
  process.exit(2);
}
try { process.title = "${HERDR_KEEPER_TITLE}"; } catch {}
function stat(pid) {
  try {
    const s = readFileSync("/proc/" + pid + "/stat", "utf8");
    const f = s.slice(s.lastIndexOf(")") + 2).split(" ");
    return { state: f[0], start: f[19] };
  } catch { return null; }
}
const since = stat(ownerPid);
function ownerAlive() {
  try { process.kill(ownerPid, 0); } catch (e) { if (!e || e.code !== "EPERM") return false; }
  if (since) {
    const now = stat(ownerPid);
    if (!now || now.state === "Z" || now.start !== since.start) return false;
  }
  return true;
}
if (!ownerAlive()) process.exit(0);
const server = spawn(bin, ["server"], { stdio: "ignore" });
let stopping = false;
function stop() {
  if (stopping) return;
  stopping = true;
  try { server.kill("SIGTERM"); } catch {}
  setTimeout(() => { try { server.kill("SIGKILL"); } catch {} }, STOP_GRACE_MS).unref();
}
server.on("error", () => process.exit(1));
server.on("exit", (code) => process.exit(stopping ? 0 : (code ?? 1)));
setInterval(() => { if (!ownerAlive()) stop(); }, POLL_MS);
for (const sig of ["SIGTERM", "SIGINT", "SIGHUP"]) process.on(sig, stop);
`;

/**
 * The process a plugin-started herdr server belongs to: the daemon process that forked this plugin
 * process (Paseo runs each plugin in a child with an IPC channel, server/plugins/runtime.ts), else this
 * process itself (the plugin loaded in-process, tests).
 */
export function herdrOwnerPid(proc: Pick<NodeJS.Process, "pid" | "ppid" | "send"> = process): number {
  return typeof proc.send === "function" && proc.ppid > 1 ? proc.ppid : proc.pid;
}
