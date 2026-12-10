/**
 * What the app shows on a bot or worker that a rate limit paused (server/limits.ts): "Paused: rate limit, resumes
 * 14:05", in the phone's local time, with the weekday when it is not today.
 */
export function pausedLabel(until: string, now = Date.now()): string {
  const d = new Date(until);
  if (Number.isNaN(d.getTime())) return "Paused: rate limit";
  const hm = `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
  const sameDay = new Date(now).toDateString() === d.toDateString();
  const day = sameDay ? "" : `${d.toLocaleDateString("en-GB", { weekday: "short" })} `;
  return `Paused: rate limit, resumes ${day}${hm}`;
}

/** The latest reset among a bot's own pause and its paused workers', or null. */
export function latestPause(...untils: Array<string | null | undefined>): string | null {
  return untils.filter((u): u is string => !!u).sort().at(-1) ?? null;
}
