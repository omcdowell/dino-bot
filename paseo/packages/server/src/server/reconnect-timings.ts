import { appendFile, mkdir, rename, stat } from "node:fs/promises";
import path from "node:path";

/**
 * Reconnect timing records from the app (reconnectTimings), one JSON object per line in
 * `$PASEO_HOME/diagnostics/reconnect-timing.jsonl`. Read them with
 * `node scripts/reconnect-stats.mjs <file>`. The file moves to `.1` (replacing the last one) once
 * it passes MAX_BYTES, so it stays bounded without a cleanup job.
 */

export const RECONNECT_TIMINGS_FILE = path.join("diagnostics", "reconnect-timing.jsonl");
const MAX_BYTES = 20 * 1024 * 1024;
const MAX_RECORD_BYTES = 8 * 1024;

export function reconnectTimingsPath(paseoHome: string): string {
  return path.join(paseoHome, RECONNECT_TIMINGS_FILE);
}

/** One append per batch; a write in progress is awaited by the next one, so lines never interleave. */
let queue: Promise<unknown> = Promise.resolve();

export interface AppendReconnectTimingsInput {
  paseoHome: string;
  records: ReadonlyArray<Record<string, unknown>>;
  receivedAt?: Date;
  /** Size at which the file moves to `.1` (default 20 MB). */
  maxBytes?: number;
}

/** Appends the records that fit (8 KB each at most); resolves to how many were written. */
export function appendReconnectTimings(input: AppendReconnectTimingsInput): Promise<number> {
  const run = queue.then(() => writeBatch(input));
  queue = run.catch(() => undefined);
  return run;
}

async function writeBatch(input: AppendReconnectTimingsInput): Promise<number> {
  const recv = (input.receivedAt ?? new Date()).toISOString();
  const lines: string[] = [];
  for (const record of input.records) {
    const line = JSON.stringify({ ...record, recv });
    if (line.length <= MAX_RECORD_BYTES) lines.push(line);
  }
  if (lines.length === 0) return 0;
  const file = reconnectTimingsPath(input.paseoHome);
  await mkdir(path.dirname(file), { recursive: true });
  const size = await stat(file).then(
    (info) => info.size,
    () => 0,
  );
  if (size > (input.maxBytes ?? MAX_BYTES)) await rename(file, `${file}.1`);
  await appendFile(file, `${lines.join("\n")}\n`, "utf8");
  return lines.length;
}
