import { readdir, readFile, readlink, realpath } from "node:fs/promises";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { basename, dirname, isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Who is asking for sudo. Any process of this user can read the local credential and send
 * `sudo.ask`, so before a request reaches the app, and again before an approved password goes
 * back, the daemon checks the asking connection with the kernel's own records (/proc, Linux):
 *
 * 1. Exactly one process holds the client end of the connection: the TCP socket's inode, from
 *    /proc/net/tcp{,6}, found among /proc/<pid>/fd (what SO_PEERCRED gives on a Unix socket;
 *    Node cannot ask for SO_PEERCRED, and the daemon listens on TCP).
 * 2. That process is `paseo sudo`'s askpass helper: the daemon's own Node running the installed
 *    `bin/paseo sudo-askpass`, with no NODE_OPTIONS (code injected into the helper would get the
 *    password).
 * 3. Its parent is sudo running for this user: real uid ours, effective uid 0 (no process of
 *    this user can make that). Its executable is checked too when /proc lets us read it (a
 *    non-root daemon cannot read a setuid process's exe link).
 * 4. sudo's own command line is `sudo -k -A [-u U] [-E] -- <argv>`, the very command the card
 *    shows, so a process cannot put one command on the card and run another.
 *
 * Anything else, or no /proc (macOS, Windows), refuses: the feature fails closed.
 */

/** The connection as the daemon sees it: its own end (local) and the asker's (remote). */
export interface SudoAskerConnection {
  localPort: number;
  remotePort: number;
}

export interface SudoAskClaim {
  argv: string[];
  runAs: string | null;
  preserveEnv: boolean;
}

export type SudoAskerCheck =
  | { ok: true; pid: number; sudoPid: number }
  | { ok: false; reason: string };

/** Checks an asking connection; null connection = not TCP (a Unix socket or in-process). */
export type SudoAskerChecker = (
  connection: SudoAskerConnection | null,
  claim: SudoAskClaim,
) => Promise<SudoAskerCheck>;

export interface SudoAskerTrust {
  /** The daemon's uid: sudo's real uid must be this. */
  uid: number;
  /** sudo's effective uid: 0. */
  sudoEffectiveUid: number;
  /** realpath of the Node the helper must run on (the daemon's own). */
  nodeExe: string;
  /** realpath of the installed `bin/paseo`, or null when it cannot be found (refuse). */
  cliEntry: string | null;
  /** Accepted realpaths of sudo, used when its exe link is readable. */
  sudoExes: string[];
  /** How many leading command-line entries are sudo itself (1 for `sudo`), or null if not sudo. */
  sudoLauncher: (cmdline: string[]) => number | null;
}

/** What the check reads from /proc. */
export interface ProcReader {
  socketOwners(connection: SudoAskerConnection): Promise<number[]>;
  ppid(pid: number): Promise<number>;
  uids(pid: number): Promise<{ real: number; effective: number }>;
  cmdline(pid: number): Promise<string[]>;
  /** realpath of the executable, or null when /proc will not say (EACCES). */
  exe(pid: number): Promise<string | null>;
  environ(pid: number): Promise<Record<string, string>>;
}

/** The arguments `paseo sudo` gives sudo (cli/src/commands/sudo/sudo.ts buildSudoInvocation). */
export function expectedSudoArgs(claim: SudoAskClaim): string[] {
  return [
    "-k",
    "-A",
    ...(claim.runAs ? ["-u", claim.runAs] : []),
    ...(claim.preserveEnv ? ["-E"] : []),
    "--",
    ...claim.argv,
  ];
}

/** The askpass script's exec line (cli/bin/paseo-sudo-askpass), after the Node binary. */
const HELPER_NODE_FLAGS = ["--disable-warning=DEP0040"];
const HELPER_COMMAND = "sudo-askpass";

function sameArgs(a: string[], b: string[]): boolean {
  return a.length === b.length && a.every((value, index) => value === b[index]);
}

async function realpathOrNull(path: string): Promise<string | null> {
  try {
    return await realpath(path);
  } catch {
    return null;
  }
}

async function checkHelper(
  pid: number,
  trust: SudoAskerTrust,
  proc: ProcReader,
): Promise<string | null> {
  if ((await proc.exe(pid)) !== trust.nodeExe) return "it is not running the daemon's Node";
  const cmdline = await proc.cmdline(pid);
  const flags = cmdline.slice(1, 1 + HELPER_NODE_FLAGS.length);
  const script = cmdline[1 + HELPER_NODE_FLAGS.length];
  if (
    !sameArgs(flags, HELPER_NODE_FLAGS) ||
    cmdline[2 + HELPER_NODE_FLAGS.length] !== HELPER_COMMAND
  )
    return "it is not paseo's askpass helper";
  if (!trust.cliEntry || !script || !isAbsolute(script)) return "it is not paseo's askpass helper";
  if ((await realpathOrNull(script)) !== trust.cliEntry) return "it runs a different paseo CLI";
  const environ = await proc.environ(pid);
  if ((environ.NODE_OPTIONS ?? "").trim() !== "") return "NODE_OPTIONS is set in the helper";
  return null;
}

async function checkSudo(
  sudoPid: number,
  claim: SudoAskClaim,
  trust: SudoAskerTrust,
  proc: ProcReader,
): Promise<string | null> {
  const uids = await proc.uids(sudoPid);
  if (uids.real !== trust.uid || uids.effective !== trust.sudoEffectiveUid)
    return "its parent is not sudo run by this user";
  const exe = await proc.exe(sudoPid);
  if (exe !== null && !trust.sudoExes.includes(exe)) return "its parent is not the system's sudo";
  const cmdline = await proc.cmdline(sudoPid);
  const launcher = trust.sudoLauncher(cmdline);
  if (launcher === null) return "its parent is not sudo";
  if (!sameArgs(cmdline.slice(launcher), expectedSudoArgs(claim)))
    return "sudo is running a different command from the one in the request";
  return null;
}

/** The checks in the comment at the top; the first failure is the reason. */
export async function checkSudoAsker(input: {
  connection: SudoAskerConnection | null;
  claim: SudoAskClaim;
  trust: SudoAskerTrust;
  proc: ProcReader;
}): Promise<SudoAskerCheck> {
  const { connection, claim, trust, proc } = input;
  if (!connection) return { ok: false, reason: "the connection is not over TCP on this machine" };
  try {
    const owners = await proc.socketOwners(connection);
    if (owners.length !== 1) {
      return {
        ok: false,
        reason:
          owners.length === 0
            ? "no process of this user holds the connection"
            : "more than one process holds the connection",
      };
    }
    const pid = owners[0]!;
    const helperProblem = await checkHelper(pid, trust, proc);
    if (helperProblem) return { ok: false, reason: helperProblem };
    const sudoPid = await proc.ppid(pid);
    const sudoProblem = await checkSudo(sudoPid, claim, trust, proc);
    if (sudoProblem) return { ok: false, reason: sudoProblem };
    return { ok: true, pid, sudoPid };
  } catch {
    // No /proc (not Linux), or a process went away mid-check.
    return { ok: false, reason: "the asking process could not be checked" };
  }
}

// ---- /proc

/** "0100007F:1F90" or a 32-hex-digit IPv6 address: only the port matters here. */
function hexPort(field: string | undefined): number | null {
  const port = field?.split(":")[1];
  return port ? Number.parseInt(port, 16) : null;
}

/** The inode of the asker's end: local = the asker's port, remote = the daemon's. */
async function askerSocketInodes(connection: SudoAskerConnection): Promise<Set<string>> {
  const inodes = new Set<string>();
  for (const file of ["/proc/net/tcp", "/proc/net/tcp6"]) {
    let text: string;
    try {
      text = await readFile(file, "utf8");
    } catch {
      continue;
    }
    for (const line of text.split("\n").slice(1)) {
      const fields = line.trim().split(/\s+/);
      if (fields.length < 10) continue;
      if (hexPort(fields[1]) !== connection.remotePort) continue;
      if (hexPort(fields[2]) !== connection.localPort) continue;
      if (fields[9] && fields[9] !== "0") inodes.add(fields[9]);
    }
  }
  return inodes;
}

async function processesHolding(inodes: Set<string>): Promise<number[]> {
  if (inodes.size === 0) return [];
  const links = new Set([...inodes].map((inode) => `socket:[${inode}]`));
  const owners: number[] = [];
  for (const entry of await readdir("/proc")) {
    if (!/^\d+$/.test(entry)) continue;
    let fds: string[];
    try {
      fds = await readdir(`/proc/${entry}/fd`);
    } catch {
      continue; // another user's process, or gone
    }
    for (const fd of fds) {
      const target = await readlink(`/proc/${entry}/fd/${fd}`).catch(() => null);
      if (target && links.has(target)) {
        owners.push(Number(entry));
        break;
      }
    }
  }
  return owners;
}

export const linuxProcReader: ProcReader = {
  async socketOwners(connection) {
    return processesHolding(await askerSocketInodes(connection));
  },
  async ppid(pid) {
    const stat = await readFile(`/proc/${pid}/stat`, "utf8");
    // pid (comm) state ppid ...: comm may hold spaces and parentheses, so split after the last ")".
    const rest = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    return Number(rest[1]);
  },
  async uids(pid) {
    const status = await readFile(`/proc/${pid}/status`, "utf8");
    const line = status.split("\n").find((entry) => entry.startsWith("Uid:"));
    const [real, effective] = (line ?? "").split(/\s+/).slice(1).map(Number);
    if (
      real === undefined ||
      effective === undefined ||
      Number.isNaN(real) ||
      Number.isNaN(effective)
    )
      throw new Error(`no Uid line for ${pid}`);
    return { real, effective };
  },
  async cmdline(pid) {
    const raw = await readFile(`/proc/${pid}/cmdline`, "utf8");
    return raw.split("\0").slice(0, -1);
  },
  async exe(pid) {
    try {
      return await realpath(await readlink(`/proc/${pid}/exe`));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EACCES") return null;
      throw error;
    }
  },
  async environ(pid) {
    const raw = await readFile(`/proc/${pid}/environ`, "utf8");
    const env: Record<string, string> = {};
    for (const entry of raw.split("\0")) {
      const eq = entry.indexOf("=");
      if (eq > 0) env[entry.slice(0, eq)] = entry.slice(eq + 1);
    }
    return env;
  },
};

// ---- Trust for this install

const SUDO_PATHS = ["/usr/bin/sudo", "/bin/sudo", "/usr/local/bin/sudo", "/usr/sbin/sudo"];

/** The installed `bin/paseo`: the workspace package, or (DinoBot's bundle) the package root. */
export function resolveTrustedCliEntry(): string | null {
  try {
    return realpathSync(createRequire(import.meta.url).resolve("@getpaseo/cli/bin/paseo"));
  } catch {
    // The bundle's root package is @getpaseo/cli itself, with the server in its node_modules.
  }
  let dir = dirname(fileURLToPath(import.meta.url));
  for (;;) {
    const manifest = join(dir, "package.json");
    if (existsSync(manifest)) {
      try {
        const name = (JSON.parse(readFileSync(manifest, "utf8")) as { name?: unknown }).name;
        const entry = join(dir, "bin", "paseo");
        if (name === "@getpaseo/cli" && existsSync(entry)) return realpathSync(entry);
      } catch {
        // unreadable manifest: keep walking
      }
    }
    const parent = dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

export function defaultSudoAskerTrust(): SudoAskerTrust {
  const sudoExes = new Set<string>();
  for (const path of SUDO_PATHS) {
    try {
      sudoExes.add(realpathSync(path));
    } catch {
      // not installed there
    }
  }
  return {
    uid: process.getuid?.() ?? -1,
    sudoEffectiveUid: 0,
    nodeExe: realpathSync(process.execPath),
    cliEntry: resolveTrustedCliEntry(),
    sudoExes: [...sudoExes],
    sudoLauncher: (cmdline) => (cmdline[0] && basename(cmdline[0]) === "sudo" ? 1 : null),
  };
}

export function createSudoAskerChecker(
  trust: SudoAskerTrust = defaultSudoAskerTrust(),
  proc: ProcReader = linuxProcReader,
): SudoAskerChecker {
  return (connection, claim) => checkSudoAsker({ connection, claim, trust, proc });
}
