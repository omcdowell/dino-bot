// A test clock for the layer's daemon, so a screen that shows message times (a user message's time,
// a turn's "ended" time) shows the same times on every run. The daemon stamps each timeline row
// with its own wall clock and the app shows that time in the phone's time zone, so without this the
// r10 screens showed when the run happened (22:38 on one run, 12:34 on the next).
//
// The layer starts its daemon with clockEnv(file), at the real time. A check (run-layer's
// useDaemonClock) sets the wall time right before each message it composes: setClock(file, ms)
// writes the control file and waits until every live daemon process has applied it
// (daemon-clock-preload.mjs). The clock then runs at real speed from there, so a message stamped
// within the next minute always shows that minute. After the check the layer sets it back.
// The times are today's (the phone's calendar day), so the app shows them as a plain "HH:MM".
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { pathToFileURL } from "node:url";

const PRELOAD = join(import.meta.dirname, "daemon-clock-preload.mjs");

/** The daemon's extra environment for a test clock driven through `file`. */
export function clockEnv(file) {
  return { NODE_OPTIONS: `--import=${pathToFileURL(PRELOAD).href}`, IOS_SIM_CLOCK_FILE: file };
}

/** Today (local calendar day of `now`) at hh:mm:00, in ms. */
export function todayAt(hours, minutes, now = new Date()) {
  const d = new Date(now.getTime());
  d.setHours(hours, minutes, 0, 0);
  return d.getTime();
}

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === "EPERM";
  }
}

/** The pids of the processes that loaded the clock for `file` and are still running. */
export function clockProcesses(file) {
  const prefix = `${basename(file)}.proc.`;
  return readdirSync(dirname(file))
    .filter((f) => f.startsWith(prefix))
    .map((f) => Number(f.slice(prefix.length)))
    .filter((pid) => Number.isInteger(pid) && alive(pid));
}

/**
 * Sets the daemon's wall clock to `wallMs` now and resolves once every live process that loaded the
 * clock has applied it (at least one: a daemon without the clock is an error, not a silent pass).
 */
export async function setClock(file, wallMs, { timeoutMs = 10_000 } = {}) {
  const prev = existsSync(file) ? Number(readFileSync(file, "utf8").trim().split(/\s+/)[0]) : 0;
  const gen = (Number.isFinite(prev) ? prev : 0) + 1;
  writeFileSync(file, `${gen} ${Math.round(wallMs)} ${Date.now()}\n`);
  const t0 = Date.now();
  for (;;) {
    const pids = clockProcesses(file);
    const applied = (pid) => {
      try {
        return Number(readFileSync(`${file}.ack.${pid}`, "utf8")) >= gen;
      } catch {
        return false;
      }
    };
    if (pids.length && pids.every(applied)) return { gen, pids };
    if (Date.now() - t0 > timeoutMs) {
      throw new Error(`the daemon's test clock did not apply generation ${gen} within ${timeoutMs} ms (processes ${JSON.stringify(pids)})`);
    }
    await new Promise((r) => setTimeout(r, 25));
  }
}
