// Moving systemd user timers into the in-service scheduler, reversibly (`bot-schedule migrate`).
//
// For each of your timers (unit file under your home, not a template) whose service is one plain
// command: write the job (paused), `systemctl --user disable --now` the timer, then unpause the
// job, so the two never both fire. Every move is recorded in data/schedules/.migration.json;
// `--undo` removes the job first, then `enable --now`s the timer again (only if it was running).
// Anything that does not translate (ExecStartPre, EnvironmentFile=, User=, a quoted argv,
// OnBootSec only…) stays on systemd and is listed with the reason.
//
// macOS and hosts without systemd: there is nothing to migrate; the answer says so.
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname } from "node:path";
import { parseCalendar, parseSpan } from "./calendar.ts";
import { DEFAULT_TIMEOUT_SEC, NAME_RE, ScheduleFiles, type Job } from "./store.ts";

export type Systemctl = (args: string[]) => Promise<string>;

export const systemctl: Systemctl = (args) =>
  new Promise((resolve, reject) => {
    execFile("systemctl", ["--user", ...args], { timeout: 15_000, maxBuffer: 4 * 1024 * 1024 }, (error, stdout, stderr) =>
      error ? reject(new Error(String(stderr || "").trim() || error.message)) : resolve(stdout),
    );
  });

export interface MigrationEntry {
  timer: string;
  service: string;
  job: string;
  /** The timer was enabled and running before; --undo starts it again only then. */
  wasActive: boolean;
  at: string;
}

export interface Plan {
  timer: string;
  job?: Job;
  wasActive?: boolean;
  /** Why it stays on systemd. */
  skip?: string;
}

const TIMER_PROPS = ["Id", "Description", "FragmentPath", "ActiveState", "UnitFileState", "Unit", "TimersCalendar", "TimersMonotonic", "Persistent", "RandomizedDelayUSec"];
const SERVICE_PROPS = ["Id", "Type", "User", "ExecStart", "ExecStartPre", "ExecStartPost", "ExecStop", "WorkingDirectory", "Environment", "EnvironmentFiles", "TimeoutStartUSec"];

function parseShow(text: string): Map<string, Map<string, string[]>> {
  const units = new Map<string, Map<string, string[]>>();
  for (const block of text.split(/\n\s*\n/)) {
    const props = new Map<string, string[]>();
    for (const line of block.split("\n")) {
      const eq = line.indexOf("=");
      if (eq > 0) props.set(line.slice(0, eq), [...(props.get(line.slice(0, eq)) ?? []), line.slice(eq + 1)]);
    }
    const id = props.get("Id")?.[0];
    if (id) units.set(id, props);
  }
  return units;
}

/** `{ path=/x ; argv[]=/x a b ; ignore_errors=no ; … }` → argv, or null when it cannot be split safely. */
export function parseExecStart(value: string): string[] | null {
  const m = /argv\[\]=(.*?) ; ignore_errors=/.exec(value);
  if (!m) return null;
  if (/["'\\]/.test(m[1])) return null;
  const argv = m[1].trim().split(/\s+/).filter(Boolean);
  return argv.length ? argv : null;
}

/** `A=1 "B=two words" C=3` → { A: "1", B: "two words", C: "3" }. */
export function parseEnvironment(value: string): Record<string, string> {
  const env: Record<string, string> = {};
  for (const m of value.matchAll(/"([^"]*)"|(\S+)/g)) {
    const pair = m[1] ?? m[2];
    const eq = pair.indexOf("=");
    if (eq > 0) env[pair.slice(0, eq)] = pair.slice(eq + 1);
  }
  return env;
}

const field = (entry: string, key: string) => new RegExp(`(?:^|[{;]\\s*)${key}=([^;]+?)\\s*;`).exec(entry)?.[1] ?? null;

/** What `migrate` would do for each of your timers. Read-only. */
export async function planMigration(run: Systemctl, opts: { home?: string; only?: string[]; now?: Date } = {}): Promise<Plan[]> {
  const home = (opts.home ?? homedir()).replace(/\/+$/, "");
  const files = JSON.parse((await run(["list-unit-files", "--type=timer", "--output=json"])) || "[]") as Array<{ unit_file?: string }>;
  let timers = files.map((f) => f.unit_file ?? "").filter((u) => u.endsWith(".timer") && !u.includes("@"));
  if (opts.only?.length) timers = timers.filter((u) => opts.only!.includes(u) || opts.only!.includes(u.replace(/\.timer$/, "")));
  if (!timers.length) return [];
  const shownTimers = parseShow(await run(["show", "-p", TIMER_PROPS.join(","), "--", ...timers]));
  const services = [...new Set([...shownTimers.values()].map((t) => t.get("Unit")?.[0]).filter((u): u is string => !!u))];
  const shownServices = services.length ? parseShow(await run(["show", "-p", SERVICE_PROPS.join(","), "--", ...services])) : new Map();
  const now = (opts.now ?? new Date()).toISOString();
  return timers.map((timer): Plan => {
    const t = shownTimers.get(timer);
    if (!t) return { timer, skip: "systemctl show did not list it" };
    const one = (k: string) => t.get(k)?.[0] ?? "";
    if (!one("FragmentPath").startsWith(`${home}/`)) return { timer, skip: "unit file outside your home: not a bot timer" };
    const name = timer.replace(/\.timer$/, "");
    if (!NAME_RE.test(name)) return { timer, skip: "name not usable as a schedule name" };
    const serviceName = one("Unit");
    const s = shownServices.get(serviceName) as Map<string, string[]> | undefined;
    if (!s) return { timer, skip: `service ${serviceName || "?"} not found` };
    const sv = (k: string) => (s.get(k) ?? []).filter((v) => v.trim() !== "");
    if (sv("User").length) return { timer, skip: "service sets User=" };
    if (sv("EnvironmentFiles").length) return { timer, skip: "service uses EnvironmentFile=" };
    for (const k of ["ExecStartPre", "ExecStartPost", "ExecStop"]) if (sv(k).length) return { timer, skip: `service uses ${k}=` };
    const execs = sv("ExecStart");
    if (execs.length !== 1) return { timer, skip: execs.length ? "service has several ExecStart= lines" : "service has no ExecStart=" };
    const command = parseExecStart(execs[0]);
    if (!command) return { timer, skip: "ExecStart= has quoting the migration does not split" };
    const type = sv("Type")[0] ?? "";
    if (type && type !== "oneshot" && type !== "simple" && type !== "exec") return { timer, skip: `service Type=${type}` };

    const calendar = (t.get("TimersCalendar") ?? []).map((e) => field(e, "OnCalendar")).filter((v): v is string => !!v);
    const monotonic = t.get("TimersMonotonic") ?? [];
    const everyRaw = monotonic.map((e) => field(e, "OnUnit(?:Active|Inactive)USec")).find(Boolean) ?? null;
    if (!calendar.length && !everyRaw) return { timer, skip: "only boot-time triggers (OnBootSec/OnStartupSec)" };
    try {
      calendar.forEach((c) => parseCalendar(c));
    } catch (error) {
      return { timer, skip: `calendar: ${error instanceof Error ? error.message : String(error)}` };
    }
    let every: string | undefined;
    if (!calendar.length && everyRaw) {
      try {
        every = `${parseSpan(everyRaw)}s`;
      } catch {
        return { timer, skip: `interval ${everyRaw} not understood` };
      }
    }
    const timeoutRaw = sv("TimeoutStartUSec")[0] ?? "infinity";
    let timeoutSec = DEFAULT_TIMEOUT_SEC;
    if (timeoutRaw !== "infinity") {
      try {
        timeoutSec = Math.max(1, Math.round(parseSpan(timeoutRaw)));
      } catch {
        /* keep the default */
      }
    }
    let randomDelaySec = 0;
    try {
      randomDelaySec = Math.round(parseSpan(one("RandomizedDelayUSec") || "0"));
    } catch {
      /* none */
    }
    const env = parseEnvironment(sv("Environment").join(" "));
    const cwd = (sv("WorkingDirectory")[0] ?? "").replace(/^[!-]+/, "") || home;
    const job: Job = {
      name,
      description: one("Description").replace(/^"(.*)"$/, "$1") || null,
      ...(calendar.length ? { calendar } : { every }),
      command,
      cwd,
      ...(Object.keys(env).length ? { env } : {}),
      timeoutSec,
      catchUp: one("Persistent") === "yes" ? "one" : "skip",
      ...(randomDelaySec ? { randomDelaySec } : {}),
      createdAt: now,
      migratedFrom: { timer, service: serviceName },
    };
    const wasActive = one("ActiveState") === "active" && one("UnitFileState") !== "disabled";
    return { timer, job, wasActive };
  });
}

function readEntries(path: string): MigrationEntry[] {
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8"));
    return Array.isArray(parsed.entries) ? parsed.entries : [];
  } catch {
    return [];
  }
}

function writeEntries(path: string, entries: MigrationEntry[]): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileSync(`${path}.tmp`, `${JSON.stringify({ entries }, null, 2)}\n`, { mode: 0o600 });
  renameSync(`${path}.tmp`, path);
}

export interface MigrateResult {
  moved: string[];
  skipped: Array<{ timer: string; why: string }>;
  errors: string[];
}

export async function systemdAvailable(run: Systemctl, platform = process.platform): Promise<boolean> {
  if (platform !== "linux") return false;
  try {
    await run(["--version"]);
    return true;
  } catch {
    return false;
  }
}

export async function migrate(
  files: ScheduleFiles,
  run: Systemctl,
  opts: { home?: string; only?: string[]; dryRun?: boolean; now?: Date; platform?: NodeJS.Platform } = {},
): Promise<MigrateResult & { plans: Plan[] }> {
  if (!(await systemdAvailable(run, opts.platform))) {
    return { moved: [], skipped: [], errors: ["systemd is not available on this host: nothing to migrate"], plans: [] };
  }
  const plans = await planMigration(run, opts);
  const out: MigrateResult & { plans: Plan[] } = { moved: [], skipped: [], errors: [], plans };
  const entries = readEntries(files.paths.migration);
  for (const plan of plans) {
    if (!plan.job) {
      out.skipped.push({ timer: plan.timer, why: plan.skip ?? "?" });
      continue;
    }
    if (files.get(plan.job.name)) {
      out.skipped.push({ timer: plan.timer, why: `a schedule named ${plan.job.name} already exists` });
      continue;
    }
    if (opts.dryRun) {
      out.moved.push(plan.timer);
      continue;
    }
    // Paused job first, timer off second, job on last: never both firing, never neither for long.
    files.save({ ...plan.job, paused: true });
    try {
      if (plan.wasActive) await run(["disable", "--now", "--", plan.timer]);
    } catch (error) {
      files.remove(plan.job.name);
      out.errors.push(`${plan.timer}: could not stop the timer, left on systemd: ${error instanceof Error ? error.message : String(error)}`);
      continue;
    }
    files.save({ ...plan.job, paused: !plan.wasActive });
    entries.push({ timer: plan.timer, service: plan.job.migratedFrom!.service, job: plan.job.name, wasActive: !!plan.wasActive, at: plan.job.createdAt });
    writeEntries(files.paths.migration, entries);
    out.moved.push(plan.timer);
  }
  return out;
}

/** Gives migrated timers back to systemd. `only`: some of them. */
export async function undoMigration(files: ScheduleFiles, run: Systemctl, opts: { only?: string[] } = {}): Promise<MigrateResult> {
  const out: MigrateResult = { moved: [], skipped: [], errors: [] };
  if (!existsSync(files.paths.migration)) return { ...out, errors: ["nothing was migrated"] };
  const entries = readEntries(files.paths.migration);
  const keep: MigrationEntry[] = [];
  for (const entry of entries) {
    if (opts.only?.length && !opts.only.includes(entry.job) && !opts.only.includes(entry.timer)) {
      keep.push(entry);
      continue;
    }
    // Job off first, timer on second.
    const job = files.get(entry.job);
    files.remove(entry.job);
    try {
      if (entry.wasActive && !job?.paused) await run(["enable", "--now", "--", entry.timer]);
      out.moved.push(entry.timer);
    } catch (error) {
      if (job) files.save(job);
      keep.push(entry);
      out.errors.push(`${entry.timer}: could not start the timer again, kept the schedule: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  writeEntries(files.paths.migration, keep);
  return out;
}
