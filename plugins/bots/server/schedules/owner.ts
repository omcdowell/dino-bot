// One scheduler per data dir (SO2). Two daemons that load the bots plugin on the same DINOBOT_HOME
// (a lab or e2e daemon started beside the real one without its own DINOBOT_HOME) would both run
// every schedule, and a run started by the stray one inherits its PASEO_HOME, XDG_CONFIG_HOME and
// so on. Three guards, each enough on its own for the double fire:
//
// - schedulerRefusal(env): a daemon that was not pointed at this data dir on purpose does not run
//   schedules at all (DINOBOT_HOME unset and PASEO_HOME not the data dir's own daemon home).
// - OwnerLock: `.state/owner.lock` names the one daemon (pid, its start time, PASEO_HOME) that runs
//   this folder's schedules. Another daemon waits and takes over only when that process is gone.
// - ScheduleFiles.claimSlot: moving a job's lastSlot on is an atomic compare-and-set, so even two
//   schedulers that both think they own the folder can never both fire a slot.
//
// Node has no flock, so both locks use the atomic primitives every POSIX file system has: link(2)
// (fails if the name exists; the file is complete before it is visible) and rename(2).
import { randomBytes } from "node:crypto";
import { linkSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync, mkdirSync } from "node:fs";
import { hostname } from "node:os";
import { dirname, join, resolve } from "node:path";
import { dinobotHome } from "../data-root.mjs";

export interface OwnerInfo {
  pid: number;
  /** /proc start time of pid (Linux), so a reused pid is not taken for the owner. */
  procStart: string | null;
  host: string;
  paseoHome: string | null;
  token: string;
  since: string;
}

export type OwnerCheck = { owned: true; tookOver: OwnerInfo | null } | { owned: false; holder: OwnerInfo | null };

/** Linux: field 22 of /proc/<pid>/stat (start time in clock ticks since boot); null elsewhere. */
export function procStartOf(pid: number): string | null {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    // comm (field 2) may hold spaces and parentheses: count from the last ")".
    const rest = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    return rest[19] ?? null;
  } catch {
    return null;
  }
}

/** Is the process that wrote this lock still the same running process? */
export function ownerAlive(info: OwnerInfo): boolean {
  // Another machine sharing the folder: its pids mean nothing here; never take it over.
  if (info.host !== hostname()) return true;
  if (!Number.isInteger(info.pid) || info.pid <= 0) return false;
  try {
    process.kill(info.pid, 0);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EPERM") return false;
  }
  if (info.procStart) {
    const now = procStartOf(info.pid);
    if (now !== null && now !== info.procStart) return false; // the pid was reused
  }
  return true;
}

function readOwner(path: string): OwnerInfo | null | "missing" {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? "missing" : null;
  }
  try {
    const info = JSON.parse(text) as OwnerInfo;
    return info && typeof info.token === "string" ? info : null;
  } catch {
    return null;
  }
}

export class OwnerLock {
  readonly path: string;
  private readonly info: OwnerInfo;
  private readonly alive: (info: OwnerInfo) => boolean;

  constructor(path: string, opts: { paseoHome?: string | null; alive?: (info: OwnerInfo) => boolean } = {}) {
    this.path = path;
    this.alive = opts.alive ?? ownerAlive;
    this.info = {
      pid: process.pid,
      procStart: procStartOf(process.pid),
      host: hostname(),
      paseoHome: opts.paseoHome ? resolve(opts.paseoHome) : null,
      token: randomBytes(12).toString("hex"),
      since: new Date().toISOString(),
    };
  }

  get me(): OwnerInfo {
    return this.info;
  }

  /** Owns the folder now? Takes the lock when it is free, or when its owner is gone. */
  check(): OwnerCheck {
    let tookOver: OwnerInfo | null = null;
    for (let attempt = 0; attempt < 3; attempt++) {
      const holder = readOwner(this.path);
      if (holder !== "missing" && holder?.token === this.info.token) return { owned: true, tookOver };
      if (holder === "missing") {
        if (this.create()) return { owned: true, tookOver };
        continue; // someone else created it first: look again
      }
      if (holder && this.alive(holder)) return { owned: false, holder };
      // Stale (owner gone) or unreadable: move it aside, but only if it is still the one we judged.
      if (!this.removeIfStill(holder)) continue;
      tookOver = holder;
    }
    const holder = readOwner(this.path);
    return { owned: false, holder: holder === "missing" ? null : holder };
  }

  /** Gives the folder up (daemon stopping); only if this instance still holds it. */
  release(): void {
    const holder = readOwner(this.path);
    if (holder !== "missing" && holder?.token === this.info.token) this.removeIfStill(holder);
  }

  private create(): boolean {
    mkdirSync(dirname(this.path), { recursive: true, mode: 0o700 });
    const tmp = `${this.path}.${process.pid}.${this.info.token}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(this.info)}\n`, { mode: 0o600 });
    try {
      linkSync(tmp, this.path); // atomic, and fails when the name is taken
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
      throw error;
    } finally {
      try {
        unlinkSync(tmp);
      } catch {}
    }
  }

  /** Renames the lock aside if it is still `expected` (same token; null = unreadable); puts back
   * anything else it caught (a lock another daemon created meanwhile). */
  private removeIfStill(expected: OwnerInfo | null): boolean {
    const aside = `${this.path}.${process.pid}.${randomBytes(6).toString("hex")}.old`;
    try {
      renameSync(this.path, aside);
    } catch {
      return false; // gone already: someone else moved it
    }
    const moved = readOwner(aside);
    const same = expected ? moved !== "missing" && moved?.token === expected.token : moved === null;
    if (!same) {
      try {
        linkSync(aside, this.path); // back, unless a newer lock is already there
      } catch {}
    }
    try {
      unlinkSync(aside);
    } catch {}
    return same;
  }
}

/** True when the file `p` was modified within the last `ms` (a claim another scheduler just made). */
export function freshFile(p: string, ms: number, now = Date.now()): boolean {
  try {
    return now - statSync(p).mtimeMs < ms;
  } catch {
    return false;
  }
}

/**
 * Why this daemon must not run the schedules of its data dir, or null when it may. A daemon runs
 * them only when it was pointed at the data on purpose: DINOBOT_HOME set (the installed service
 * always sets it), or PASEO_HOME being the data dir's own daemon home (DINOBOT_HOME/paseo). A lab or
 * test daemon with its own PASEO_HOME and no DINOBOT_HOME would otherwise fall back to the real
 * ~/.dinobot and run the real schedules with its own environment.
 */
export function schedulerRefusal(env: NodeJS.ProcessEnv = process.env): string | null {
  if (env.DINOBOT_HOME?.trim()) return null;
  const root = dinobotHome(env);
  const own = join(root, "paseo");
  const paseoHome = env.PASEO_HOME?.trim() ? resolve(env.PASEO_HOME.trim()) : null;
  if (paseoHome && paseoHome === own) return null;
  return `DINOBOT_HOME is not set and PASEO_HOME (${paseoHome ?? "unset"}) is not ${own}: this looks like a lab or test daemon, so it does not run the schedules in ${join(root, "data", "schedules")}. Give it its own DINOBOT_HOME (or set DINOBOT_HOME=${root} if this daemon should run them).`;
}
