import { readFileSync } from "node:fs";

/**
 * Ties a test or lab daemon's lifetime to the process that started it.
 *
 * `PASEO_OWNER_PID=<pid>` is set only by test and lab launchers (the e2e helpers, the e2e shell
 * scripts, `scripts/lab-daemon.sh`). The supervisor then polls that pid and shuts down
 * gracefully once it is gone, whatever ended it: a SIGKILL from a timeout, a closed terminal
 * pane, an OOM kill. An `EXIT` trap or an `afterAll` never runs in those cases, and the daemon
 * was otherwise left running for weeks (DT5, 21 Dec: five strays, one on 0.0.0.0).
 *
 * The installed service never sets it, so this is inert there.
 *
 * Pid reuse: on Linux the owner's start time (/proc/<pid>/stat field 22) is recorded at start,
 * and a pid that is alive but started at another time counts as gone.
 */
export const OWNER_PID_ENV = "PASEO_OWNER_PID";

export interface OwnerWatchDeps {
  isAlive?: (pid: number) => boolean;
  startTime?: (pid: number) => string | null;
  setInterval?: (fn: () => void, ms: number) => { unref?: () => void };
  clearInterval?: (timer: unknown) => void;
}

export interface OwnerWatch {
  ownerPid: number;
  stop(): void;
}

export function parseOwnerPid(raw: string | undefined): number | null {
  if (raw === undefined || raw.trim() === "") return null;
  if (!/^\d+$/.test(raw.trim())) {
    throw new Error(`${OWNER_PID_ENV} must be a process id, got ${JSON.stringify(raw)}`);
  }
  const pid = Number(raw.trim());
  if (!Number.isSafeInteger(pid) || pid <= 1) {
    throw new Error(`${OWNER_PID_ENV} must be a process id above 1, got ${JSON.stringify(raw)}`);
  }
  return pid;
}

export function isPidAlive(pid: number): boolean {
  // A killed owner its parent has not reaped yet still answers kill(pid, 0): a zombie is gone.
  if (procState(pid) === "Z") return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM: it exists, it is just not ours to signal.
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

function procStatFields(pid: number): string[] | null {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    // The command name (field 2) may contain spaces and parentheses: split after its last ")".
    return stat.slice(stat.lastIndexOf(")") + 2).split(" ");
  } catch {
    return null;
  }
}

/** Linux: the process state letter (R, S, Z...); null elsewhere or if unreadable. */
export function procState(pid: number): string | null {
  return procStatFields(pid)?.[0] ?? null;
}

/** Linux: the process start time in clock ticks since boot; null elsewhere or if unreadable. */
export function procStartTime(pid: number): string | null {
  return procStatFields(pid)?.[19] ?? null;
}

/**
 * Starts watching `ownerPid`; calls `onGone(reason)` once when it is gone. Checks once at once
 * (an owner already dead at start ends the daemon at start) and then every `intervalMs`.
 * The timer is unref'd: it never keeps a process alive by itself.
 */
export function watchOwner(
  ownerPid: number,
  onGone: (reason: string) => void,
  intervalMs = 1000,
  deps: OwnerWatchDeps = {},
): OwnerWatch {
  const isAlive = deps.isAlive ?? isPidAlive;
  const startTime = deps.startTime ?? procStartTime;
  const setTimer = deps.setInterval ?? setInterval;
  const clearTimer =
    deps.clearInterval ?? ((timer: unknown) => clearInterval(timer as NodeJS.Timeout));
  const startedAt = startTime(ownerPid);
  let fired = false;
  let timer: unknown = null;

  const check = (): void => {
    if (fired) return;
    let reason: string | null = null;
    if (!isAlive(ownerPid)) {
      reason = `owner_gone: ${OWNER_PID_ENV} ${ownerPid} has exited`;
    } else if (startedAt !== null && startTime(ownerPid) !== startedAt) {
      reason = `owner_gone: ${OWNER_PID_ENV} ${ownerPid} is now another process (pid reused)`;
    }
    if (reason === null) return;
    fired = true;
    if (timer !== null) clearTimer(timer);
    onGone(reason);
  };

  check();
  if (!fired) {
    const handle = setTimer(check, intervalMs);
    handle.unref?.();
    timer = handle;
  }
  return {
    ownerPid,
    stop: () => {
      fired = true;
      if (timer !== null) clearTimer(timer);
    },
  };
}
