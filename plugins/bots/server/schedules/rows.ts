// In-service bot schedules as rows of the app's Schedules list (`bots.timers`), next to any
// timers still on systemd. Same row shape, `source: "dinobot"`, and `unit` = `<name>.timer` so an
// app built before the in-service scheduler can still pause/resume them through bots.timers.set
// (setPaused below takes that unit name).
import type { SystemdTimerDto, TimersAnswerDto } from "../../shared/timers-rpc";
import { describeSchedule, summariseCalendars } from "../systemd-timers";
import { Cadence, jitterMs } from "./scheduler.ts";
import type { ScheduleFiles } from "./store.ts";

export function scheduleRows(files: ScheduleFiles, now = new Date()): SystemdTimerDto[] {
  return files.list().jobs.map((job): SystemdTimerDto => {
    const state = files.state(job.name);
    const last = state.history.filter((r) => r.status !== "skipped-overlap" && r.status !== "missed").at(-1) ?? null;
    let next: Date | null = null;
    if (!job.paused) {
      const after = new Date(Math.max(Date.parse(state.lastSlot ?? job.createdAt), now.getTime() - 1));
      const slot = new Cadence(job).next(after);
      next = slot ? new Date(slot.getTime() + jitterMs(job, slot)) : null;
    }
    const lastResult = state.running ? "running" : !last ? "never" : last.status === "ok" ? "ok" : "failed";
    return {
      unit: `${job.name}.timer`,
      name: job.name,
      description: job.description ?? null,
      schedule: job.calendar ? summariseCalendars(job.calendar) : describeSchedule([], [`{ OnUnitActiveUSec=${job.every} ; }`]),
      nextRunAt: next?.toISOString() ?? null,
      lastRunAt: state.running?.startedAt ?? last?.startedAt ?? null,
      timerState: job.paused ? "paused" : "active",
      lastResult,
      resultDetail:
        lastResult === "failed" && last
          ? last.status === "timeout"
            ? `stopped after ${last.detail ?? "its time limit"}`
            : last.status === "unknown"
              ? "unknown (daemon restarted)"
              : last.signal
                ? `signal ${last.signal}`
                : `exit ${last.exitCode}`
          : null,
      system: false,
      source: "dinobot",
    };
  });
}

/** Merges in-service rows into a systemd answer: in-service first by next run, then systemd. */
export function withScheduleRows(answer: TimersAnswerDto, files: ScheduleFiles, now = new Date()): TimersAnswerDto {
  const ours = scheduleRows(files, now);
  const names = new Set(ours.map((r) => r.unit));
  const key = (t: SystemdTimerDto) => `${t.nextRunAt ?? "￿"}|${t.name}`;
  const timers = [...ours, ...answer.timers.filter((t) => !names.has(t.unit))].sort((a, b) => (key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0));
  return { ...answer, timers };
}

/** Pause/resume an in-service schedule by its row's unit name; false when there is none. */
export function setPaused(files: ScheduleFiles, unit: string, paused: boolean): boolean {
  const job = files.get(unit.replace(/\.timer$/, ""));
  if (!job) return false;
  files.save({ ...job, paused });
  return true;
}
