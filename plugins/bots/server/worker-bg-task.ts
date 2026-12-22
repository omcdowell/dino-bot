/**
 * Is a Claude Code worker waiting on its own background task? (2026-12-04: stall-watch flagged busy
 * workers.) While Claude Code waits for a background Bash (`run_in_background`, or a command moved to
 * the background) to finish, herdr shows the agent `idle`/`done` and Claude Code's session record
 * (`<config>/sessions/<pid>.json`) is not "busy" (measured on 2.1.334 and 2.1.354: status "shell"). The transcript
 * is the source of truth:
 *   - start: a main-thread `user` entry whose tool result carries `toolUseResult.backgroundTaskId`
 *     (the Bash result "Command running in background with ID: <id>. Output is being written to: …");
 *     the command is the `input.command` of the matching assistant `tool_use`;
 *   - end: a `<task-notification>` naming the id (Claude Code writes one for completed, failed and
 *     killed tasks: a `queue-operation` enqueue, a `queued_command` attachment, or a user prompt), or a
 *     TaskStop/KillShell call for it.
 * A background shell dies with the Claude Code process that started it, so a task counts only while
 * that process lives: the session record must name a live pid that started at or before the task.
 * The whole transcript counts, however much a job's wait adds to it (2026-12-22: 0.9 MB in 4 minutes, screenshots and
 * `api-request-blob` copies). It is read once per process of ours, after that only what was added (scanAdded). The
 * record's status "shell" is not asked: older versions do not write it, and it does not say which job or since when.
 *
 * Imports carry `.ts` extensions so bin/bot-worker.mjs can run this file with Node type stripping.
 */
import { open, readdir, readFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";

export type BackgroundTask = {
  /** Claude Code's task id (`bfbw9518l`). */
  id: string;
  /** The command that started it, as given to Bash (may be empty when not found). */
  command: string;
  /** When the start was written (the tool result), ISO. */
  startedAt: string;
};

/** Cap on how long a live background task keeps a worker "running", without launch minutes. */
export const BG_CAP_DEFAULT_MIN = 30;
const READ_BLOCK = 1024 * 1024;
/** Commands kept to name a job by; its result follows its call directly, so a few would do. */
const MAX_COMMANDS = 100;
const TASK_ID_RE = /<task-id>\s*([^<\s]+)\s*<\/task-id>/;
const NOTIFY_RE = /^\s*(?:\[SYSTEM NOTIFICATION[^\n]*\n[\s\S]*?)?<task-notification>/;

const notificationId = (text: unknown): string | null =>
  typeof text === "string" && text.includes("<task-notification>") && NOTIFY_RE.test(text) ? (TASK_ID_RE.exec(text)?.[1] ?? null) : null;

const textParts = (content: unknown): string[] =>
  typeof content === "string" ? [content] : Array.isArray(content) ? content.map((p) => (p?.type === "text" && typeof p.text === "string" ? p.text : "")) : [];

/** The last background task the transcript lines (oldest first) started and that has not ended, or null. */
export function liveBackgroundTask(lines: readonly string[]): BackgroundTask | null {
  return scanTranscript(lines).task;
}

/**
 * liveBackgroundTask plus `lastToolAt`: when the worker last called a tool on its main thread (ISO), or null. A task
 * started before the worker's last report is still its current job's when it called tools after that report (a
 * mid-job progress report, 2026-12-11), not a leftover of the reported job (server/workers.ts resolveWorker).
 */
export function scanTranscript(lines: readonly string[]): { task: BackgroundTask | null; lastToolAt: string | null } {
  const scan = newScan();
  scanLines(scan, lines);
  return result(scan);
}

type Scan = { commands: Map<string, string>; live: Map<string, BackgroundTask>; lastToolAt: string | null };
const newScan = (): Scan => ({ commands: new Map(), live: new Map(), lastToolAt: null });
const result = (scan: Scan) => ({ task: [...scan.live.values()].at(-1) ?? null, lastToolAt: scan.lastToolAt });

/** Takes the next lines of a transcript into `scan`. */
function scanLines(scan: Scan, lines: Iterable<string>): void {
  const { commands, live } = scan;
  for (const line of lines) {
    let entry: any;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    if (!entry || typeof entry !== "object") continue;
    // ends
    const ended =
      (entry.type === "queue-operation" && notificationId(entry.content)) ||
      (entry.type === "attachment" && notificationId(entry.attachment?.prompt)) ||
      (entry.type === "user" && entry.isSidechain !== true && textParts(entry.message?.content).map(notificationId).find(Boolean)) ||
      null;
    if (ended) live.delete(ended);
    if (entry.isSidechain === true || !entry.message) continue;
    const content = Array.isArray(entry.message.content) ? entry.message.content : [];
    if (entry.type === "assistant") {
      for (const part of content) {
        if (part?.type !== "tool_use") continue;
        if (typeof entry.timestamp === "string" && !Number.isNaN(Date.parse(entry.timestamp))) scan.lastToolAt = entry.timestamp;
        const input = part.input ?? {};
        if ((part.name === "TaskStop" || part.name === "KillShell" || part.name === "KillBash") && typeof (input.task_id ?? input.shell_id) === "string") {
          live.delete(input.task_id ?? input.shell_id);
        } else if (typeof part.id === "string" && typeof input.command === "string") {
          commands.set(part.id, input.command);
          if (commands.size > MAX_COMMANDS) commands.delete(commands.keys().next().value!);
        }
      }
    } else if (entry.type === "user") {
      const id = entry.toolUseResult?.backgroundTaskId;
      if (typeof id !== "string" || !id || typeof entry.timestamp !== "string" || Number.isNaN(Date.parse(entry.timestamp))) continue;
      const toolId = content.find((p: any) => p?.type === "tool_result")?.tool_use_id;
      live.delete(id);
      live.set(id, { id, command: (typeof toolId === "string" && commands.get(toolId)) || "", startedAt: entry.timestamp });
    }
  }
}

/** What every line scanLines acts on contains; the rest (screenshots, request copies) is not even decoded. */
const MARKS = ['"tool_use"', "backgroundTaskId", "<task-notification>"].map((mark) => Buffer.from(mark));

/** A transcript read up to `pos`, the end of its last whole line. */
type Position = Scan & { ino: number; pos: number; read: number };
const positions = new Map<string, Promise<Position>>();

/**
 * scanTranscript of a whole transcript, reading only what was added since the last call for it in this process (`read`:
 * bytes read now). Calls for one transcript run one after the other.
 */
export async function scanAdded(transcript: string): Promise<{ task: BackgroundTask | null; lastToolAt: string | null; read: number }> {
  const before = positions.get(transcript);
  const next = (before ?? Promise.resolve(null)).catch(() => null).then((position) => readAdded(transcript, position));
  positions.set(transcript, next);
  const position = await next;
  return { ...result(position), read: position.read };
}

async function readAdded(path: string, before: Position | null): Promise<Position> {
  const handle = await open(path, "r");
  try {
    const { size, ino } = await handle.stat();
    // Another or a shorter file: from the start.
    const p: Position = before && before.ino === ino && before.pos <= size ? before : { ...newScan(), ino, pos: 0, read: 0 };
    p.read = 0;
    let rest: Buffer[] = [];
    for (let at = p.pos; at < size; ) {
      const { buffer, bytesRead } = await handle.read(Buffer.alloc(Math.min(READ_BLOCK, size - at)), 0, null, at);
      if (!bytesRead) break;
      at += bytesRead;
      p.read += bytesRead;
      const block = buffer.subarray(0, bytesRead);
      let start = 0;
      for (let nl: number; (nl = block.indexOf(10, start)) >= 0; start = nl + 1) {
        const line = Buffer.concat([...rest, block.subarray(start, nl)]);
        rest = [];
        if (MARKS.some((mark) => line.includes(mark))) scanLines(p, [line.toString("utf8")]);
        p.pos = at - bytesRead + nl + 1;
      }
      if (start < bytesRead) rest.push(block.subarray(start));
    }
    return p;
  } finally {
    await handle.close();
  }
}

/**
 * The running Claude Code process of this transcript (`<config>/projects/<slug>/<session id>.jsonl`):
 * its `<config>/sessions/<pid>.json` record, when its pid is alive. Null otherwise.
 */
async function liveProcess(transcript: string): Promise<{ startedAt: number | null } | null> {
  if (!transcript.endsWith(".jsonl") || basename(dirname(dirname(transcript))) !== "projects") return null;
  const sessionId = basename(transcript, ".jsonl");
  const dir = join(dirname(dirname(dirname(transcript))), "sessions");
  const names = await readdir(dir).catch(() => [] as string[]);
  for (const name of names) {
    if (!/^\d+\.json$/.test(name)) continue;
    let record: any;
    try {
      record = JSON.parse(await readFile(join(dir, name), "utf8"));
    } catch {
      continue;
    }
    if (record?.sessionId !== sessionId || !alive(record.pid)) continue;
    return { startedAt: typeof record.startedAt === "number" ? record.startedAt : null };
  }
  return null;
}

function alive(pid: unknown): boolean {
  if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** The live background task of a Claude Code transcript, if its process still runs; else null. */
export async function readLiveBackgroundTask(transcript: string): Promise<BackgroundTask | null> {
  return (await readBackground(transcript))?.background ?? null;
}

/** readLiveBackgroundTask with the worker's last tool call (scanTranscript), or null without a live task. */
export async function readBackground(transcript: string): Promise<{ background: BackgroundTask; lastToolAt: string | null } | null> {
  // First the process: without one no job is live, and nothing need be read or kept.
  const proc = await liveProcess(transcript);
  if (!proc) {
    positions.delete(transcript);
    return null;
  }
  const { task, lastToolAt } = await scanAdded(transcript);
  if (!task) return null;
  // A later process (claude --resume) did not inherit the earlier one's background shells.
  if (proc.startedAt !== null && proc.startedAt > Date.parse(task.startedAt)) return null;
  return { background: task, lastToolAt };
}

/** One line for the bot: the command with whitespace collapsed, clipped. */
export function shortCommand(command: string, max = 120): string {
  const one = command.replace(/\s+/g, " ").trim() || "(command unknown)";
  return one.length > max ? `${one.slice(0, max - 1)}…` : one;
}

/** The stall-watch line for a background task past its cap. */
export const backgroundStallText = (task: BackgroundTask, now: number) =>
  `background job running ${Math.floor((now - Date.parse(task.startedAt)) / 60_000)} min: ${shortCommand(task.command)}`;
