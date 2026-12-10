// Bot schedules on disk (DINOBOT_HOME layout):
//   data/schedules/<name>.json        the job, as the user or `bot-schedule migrate` wrote it
//   data/schedules/.state/<name>.json what the scheduler did (last slot, the run in progress, history)
//   logs/schedules/<name>.log         each run's output, appended
// The daemon re-reads the folder on every tick, so `bot-schedule` edits apply without a restart.
// Plain JSON, hand-validated: the CLI runs under Node's type stripping with no dependencies.
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { dataPaths } from "../data-root.mjs";
import { parseCalendar, parseSpan } from "./calendar.ts";

export const NAME_RE = /^[A-Za-z0-9_][A-Za-z0-9._:-]*$/;
/** A run that hangs is stopped after this unless the job says otherwise (cf. a 4 h hang). */
export const DEFAULT_TIMEOUT_SEC = 30 * 60;

export interface Job {
  name: string;
  description?: string | null;
  /** OnCalendar= specs (any one matching fires), or `every` (a span: "15min"). */
  calendar?: string[];
  every?: string;
  /** argv; no shell. Wrap in ["/bin/sh", "-c", "…"] for shell syntax. */
  command: string[];
  cwd?: string | null;
  env?: Record<string, string>;
  /** Hard limit per run (seconds); the process group gets SIGTERM, then SIGKILL 10 s later. */
  timeoutSec?: number;
  /** Missed slots while the daemon was down or asleep: "one" runs the latest once (systemd
   * Persistent=true), "skip" waits for the next slot. */
  catchUp?: "one" | "skip";
  /** Only catch up when the missed slot is at most this old (seconds). Absent = any age. */
  catchUpWithinSec?: number | null;
  /** Spread each fire over 0..N seconds (systemd RandomizedDelaySec), stable per slot. */
  randomDelaySec?: number;
  /** Bot told when a run fails or is stopped; absent = the host's escalation bot. */
  notify?: string | null;
  paused?: boolean;
  createdAt: string;
  /** Set by `bot-schedule migrate`; `--undo` uses it to give the timer back to systemd. */
  migratedFrom?: { timer: string; service: string } | null;
}

export type RunStatus = "ok" | "failed" | "timeout" | "unknown";

export interface RunRecord {
  slot: string;
  startedAt: string;
  endedAt: string | null;
  status: RunStatus | "running" | "skipped-overlap" | "missed";
  exitCode?: number | null;
  signal?: string | null;
  detail?: string | null;
  notified?: boolean;
}

export interface JobState {
  /** The last slot the scheduler decided about (ran, skipped or missed). Next fire is after it. */
  lastSlot: string | null;
  running: (RunRecord & { pid: number; pgid: number; deadline: string }) | null;
  history: RunRecord[];
}

export const HISTORY_MAX = 20;

export function schedulePaths(env: NodeJS.ProcessEnv = process.env) {
  const paths = dataPaths(env) as { data: string; logs: string };
  const dir = join(paths.data, "schedules");
  return {
    dir,
    stateDir: join(dir, ".state"),
    logDir: join(paths.logs, "schedules"),
    migration: join(dir, ".migration.json"),
  };
}

/** Throws with the first problem; returns the job with defaults left absent. */
export function validateJob(raw: unknown, file = "job"): Job {
  const job = raw as Job;
  const bad = (why: string) => new Error(`${file}: ${why}`);
  if (!job || typeof job !== "object") throw bad("not an object");
  if (typeof job.name !== "string" || !NAME_RE.test(job.name)) throw bad(`bad name ${JSON.stringify(job.name)}`);
  if (!Array.isArray(job.command) || !job.command.length || !job.command.every((a) => typeof a === "string")) {
    throw bad("command must be a non-empty argv array");
  }
  const hasCal = Array.isArray(job.calendar) && job.calendar.length > 0;
  if (hasCal === (typeof job.every === "string")) throw bad("give exactly one of calendar or every");
  if (hasCal) job.calendar!.forEach((spec) => parseCalendar(spec));
  else if (parseSpan(job.every!) < 60) throw bad("every must be at least 1min");
  if (job.timeoutSec !== undefined && !(Number.isFinite(job.timeoutSec) && job.timeoutSec > 0)) throw bad("timeoutSec must be > 0");
  if (job.catchUp !== undefined && job.catchUp !== "one" && job.catchUp !== "skip") throw bad("catchUp must be one or skip");
  if (typeof job.createdAt !== "string" || Number.isNaN(Date.parse(job.createdAt))) throw bad("createdAt must be a date");
  return job;
}

function writeAtomic(path: string, data: unknown): void {
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
  renameSync(tmp, path);
}

export class ScheduleFiles {
  readonly paths: ReturnType<typeof schedulePaths>;
  constructor(env: NodeJS.ProcessEnv = process.env) {
    this.paths = schedulePaths(env);
  }

  /** Every valid job; invalid files come back as errors (listed, never run). */
  list(): { jobs: Job[]; errors: string[] } {
    let names: string[];
    try {
      names = readdirSync(this.paths.dir).filter((f) => f.endsWith(".json") && !f.startsWith("."));
    } catch {
      return { jobs: [], errors: [] };
    }
    const jobs: Job[] = [];
    const errors: string[] = [];
    for (const file of names.sort()) {
      try {
        const job = validateJob(JSON.parse(readFileSync(join(this.paths.dir, file), "utf8")), file);
        if (`${job.name}.json` !== file) throw new Error(`${file}: name ${job.name} does not match the file name`);
        jobs.push(job);
      } catch (error) {
        errors.push(error instanceof Error ? error.message : String(error));
      }
    }
    return { jobs, errors };
  }

  get(name: string): Job | null {
    return this.list().jobs.find((j) => j.name === name) ?? null;
  }

  save(job: Job): void {
    validateJob(job, `${job.name}.json`);
    mkdirSync(this.paths.dir, { recursive: true, mode: 0o700 });
    writeAtomic(join(this.paths.dir, `${job.name}.json`), job);
  }

  remove(name: string): void {
    rmSync(join(this.paths.dir, `${name}.json`), { force: true });
    rmSync(join(this.paths.stateDir, `${name}.json`), { force: true });
  }

  state(name: string): JobState {
    try {
      const s = JSON.parse(readFileSync(join(this.paths.stateDir, `${name}.json`), "utf8")) as JobState;
      return { lastSlot: s.lastSlot ?? null, running: s.running ?? null, history: Array.isArray(s.history) ? s.history : [] };
    } catch {
      return { lastSlot: null, running: null, history: [] };
    }
  }

  saveState(name: string, state: JobState): void {
    mkdirSync(this.paths.stateDir, { recursive: true, mode: 0o700 });
    writeAtomic(join(this.paths.stateDir, `${name}.json`), { ...state, history: state.history.slice(-HISTORY_MAX) });
  }

  logPath(name: string): string {
    mkdirSync(this.paths.logDir, { recursive: true, mode: 0o700 });
    return join(this.paths.logDir, `${name}.log`);
  }
}
