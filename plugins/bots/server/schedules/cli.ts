// bot-schedule: list bot schedules, pause/resume one, and move systemd user timers into the
// in-service scheduler (and back). Run by bin/bot-schedule.mjs under Node's type stripping.
//
//   bot-schedule list
//   bot-schedule pause <name> | resume <name>
//   bot-schedule migrate [--dry-run] [--only a,b]     systemd timers → in-service schedules
//   bot-schedule migrate --undo [--only a,b]          give them back to systemd
import { parseArgs } from "node:util";
import { ScheduleFiles } from "./store.ts";
import { Cadence, jitterMs } from "./scheduler.ts";
import { migrate, systemctl, undoMigration, type Systemctl } from "./migrate.ts";

export const USAGE = [
  "bot-schedule list",
  "bot-schedule pause <name> | resume <name>",
  "bot-schedule migrate [--dry-run] [--only a,b]   move systemd user timers into DinoBot's scheduler",
  "bot-schedule migrate --undo [--only a,b]        give migrated timers back to systemd",
];

/** The cadence in one short line: at most 3 specs, then "+N more". */
export function when(job: { calendar?: string[]; every?: string }): string {
  if (!job.calendar) return `every ${job.every}`;
  const shown = job.calendar.slice(0, 3).join(", ");
  return job.calendar.length > 3 ? `${shown} +${job.calendar.length - 3} more` : shown;
}

export function schedulerMode(env: NodeJS.ProcessEnv = process.env): "in-service" | "systemd" {
  return env.DINOBOT_SCHEDULER === "systemd" ? "systemd" : "in-service";
}

export function listLines(files: ScheduleFiles, now = new Date()): string[] {
  const { jobs, errors } = files.list();
  const lines: string[] = [];
  for (const job of jobs) {
    const state = files.state(job.name);
    const cadence = new Cadence(job);
    const next = job.paused ? null : cadence.next(new Date(Math.max(Date.parse(state.lastSlot ?? job.createdAt), now.getTime() - 1)));
    const last = state.running ? { status: `running since ${state.running.startedAt}` } : state.history.filter((r) => r.status !== "skipped-overlap").at(-1);
    lines.push(
      `${job.name}  ${job.paused ? "paused" : "active"}  ${when(job)}  next ${next ? new Date(next.getTime() + jitterMs(job, next)).toISOString() : "-"}  last ${last ? ("slot" in last ? `${last.status} ${last.endedAt ?? ""}`.trim() : last.status) : "never"}`,
    );
  }
  for (const error of errors) lines.push(`invalid: ${error}`);
  return lines.length ? lines : ["no schedules"];
}

export async function main(argv = process.argv.slice(2), env = process.env, run: Systemctl = systemctl, say = (l: string) => console.log(l)): Promise<number> {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: { "dry-run": { type: "boolean" }, undo: { type: "boolean" }, only: { type: "string" }, help: { type: "boolean", short: "h" } },
  });
  const files = new ScheduleFiles(env);
  const [cmd, name] = positionals;
  const only = values.only ? values.only.split(",").map((s) => s.trim()).filter(Boolean) : undefined;
  switch (cmd) {
    case "list":
    case undefined:
      if (values.help) break;
      if (schedulerMode(env) === "systemd") say("note: DINOBOT_SCHEDULER=systemd: the daemon does not run these schedules");
      listLines(files).forEach((l) => say(l));
      return 0;
    case "pause":
    case "resume": {
      const job = name ? files.get(name) : null;
      if (!job) {
        say(`no schedule named ${name ?? "?"}`);
        return 1;
      }
      files.save({ ...job, paused: cmd === "pause" });
      say(`${name}: ${cmd === "pause" ? "paused" : "resumed"}`);
      return 0;
    }
    case "migrate": {
      if (values.undo) {
        const r = await undoMigration(files, run, { only });
        r.moved.forEach((t) => say(`back on systemd: ${t}`));
        r.errors.forEach((e) => say(`error: ${e}`));
        return r.errors.length && !r.moved.length ? 1 : 0;
      }
      const r = await migrate(files, run, { only, dryRun: values["dry-run"], home: env.HOME });
      const verb = values["dry-run"] ? "would move" : "moved";
      for (const plan of r.plans) {
        if (!plan.job || !r.moved.includes(plan.timer)) continue;
        say(`${verb}: ${plan.timer} → ${plan.job.name} (${when(plan.job)}; limit ${plan.job.timeoutSec} s; catch-up ${plan.job.catchUp}${plan.wasActive ? "" : "; stays paused"})`);
      }
      r.skipped.forEach(({ timer, why }) => say(`stays on systemd: ${timer} (${why})`));
      r.errors.forEach((e) => say(`error: ${e}`));
      if (!values["dry-run"] && r.moved.length) say("undo: bot-schedule migrate --undo");
      return r.errors.length && !r.moved.length ? 1 : 0;
    }
  }
  USAGE.forEach((l) => say(l));
  return cmd && !values.help ? 1 : 0;
}
