// When a bot schedule fires: a subset of systemd's OnCalendar= grammar, so a migrated timer keeps
// its spec as written and the Schedules screen can describe it the same way (describeCalendar).
// Pure (no fs, no clock); time zones through Intl, so Linux and macOS compute the same instants.
//
//   [Weekdays] [Date] Time [TimeZone]
//   Weekdays  Mon | Mon,Wed | Mon..Fri | Sat,Sun
//   Date      *-*-* | YYYY-MM-DD | *-MM-DD | *-*-DD           (fields: *, n, a..b, a/b, lists)
//   Time      HH:MM[:SS]                                       (fields: *, n, a..b, a/b, */b, lists)
//   TimeZone  an IANA name (Asia/Singapore) or UTC; none = the host's zone
// Shorthands: minutely hourly daily weekly monthly. Seconds must be one fixed value (0 by default).

const DAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];

type Match = (value: number) => boolean;

export interface Calendar {
  spec: string;
  weekday: Match;
  year: Match;
  month: Match;
  day: Match;
  hour: Match;
  minute: Match;
  second: number;
  timeZone: string | undefined;
  /** A dated one-off (all date fields fixed): fires at most once. */
  oneOff: boolean;
  /** The year field as one number (a dated spec): nothing fires after it. */
  lastYear: number | null;
}

const SHORTHANDS: Record<string, string> = {
  minutely: "*-*-* *:*:00",
  hourly: "*-*-* *:00:00",
  daily: "*-*-* 00:00:00",
  weekly: "Mon *-*-* 00:00:00",
  monthly: "*-*-01 00:00:00",
};

function field(text: string, min: number, max: number, what: string): Match {
  if (text === "*") return () => true;
  const parts = text.split(",").map((part) => {
    const step = /^(\*|\d+)\/(\d+)$/.exec(part);
    if (step) {
      const start = step[1] === "*" ? min : Number(step[1]);
      const every = Number(step[2]);
      if (every <= 0) throw new Error(`bad ${what} step: ${part}`);
      return (v: number) => v >= start && (v - start) % every === 0;
    }
    const range = /^(\d+)\.\.(\d+)$/.exec(part);
    if (range) {
      const [a, b] = [Number(range[1]), Number(range[2])];
      return (v: number) => v >= a && v <= b;
    }
    if (!/^\d+$/.test(part)) throw new Error(`bad ${what}: ${part}`);
    const n = Number(part);
    if (n < min || n > max) throw new Error(`${what} out of range: ${part}`);
    return (v: number) => v === n;
  });
  return (v) => parts.some((m) => m(v));
}

function weekdays(text: string): Match {
  const set = new Set<number>();
  for (const part of text.toLowerCase().split(",")) {
    const [from, to] = part.split("..");
    const a = DAYS.indexOf(from.slice(0, 3));
    const b = to === undefined ? a : DAYS.indexOf(to.slice(0, 3));
    if (a < 0 || b < 0) throw new Error(`bad weekday: ${part}`);
    for (let d = a; ; d = (d + 1) % 7) {
      set.add(d);
      if (d === b) break;
    }
  }
  return (v) => set.has(v);
}

export function assertTimeZone(zone: string): void {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: zone }).format(0);
  } catch {
    throw new Error(`unknown time zone: ${zone}`);
  }
}

/** Parses one OnCalendar= spec; throws with the reason when it is outside the subset. */
export function parseCalendar(input: string): Calendar {
  const spec = input.trim();
  const tokens = (SHORTHANDS[spec.toLowerCase()] ?? spec).split(/\s+/).filter(Boolean);
  let timeZone: string | undefined;
  const last = tokens[tokens.length - 1];
  // A trailing zone name (Asia/Singapore, UTC). Weekday tokens only come first.
  if (tokens.length > 1 && last && /^[A-Za-z]/.test(last) && (last.includes("/") || /^(UTC|GMT)$/i.test(last))) {
    timeZone = /^(UTC|GMT)$/i.test(last) ? "UTC" : last;
    assertTimeZone(timeZone);
    tokens.pop();
  }
  let weekday: Match = () => true;
  if (tokens[0] && /^[A-Za-z]/.test(tokens[0])) weekday = weekdays(tokens.shift()!);
  let date = "*-*-*";
  if (tokens.length === 2) date = tokens.shift()!;
  if (tokens.length !== 1) throw new Error(`unsupported calendar spec: ${spec}`);
  const time = tokens[0];
  const d = /^([^-]+)-([^-]+)-([^-]+)$/.exec(date);
  if (!d) throw new Error(`bad date in calendar spec: ${spec}`);
  const t = time.split(":");
  if (t.length < 2 || t.length > 3) throw new Error(`bad time in calendar spec: ${spec}`);
  const secondText = t[2] ?? "00";
  if (!/^\d+$/.test(secondText) || Number(secondText) > 59) {
    throw new Error(`seconds must be one fixed value: ${spec}`);
  }
  return {
    spec,
    weekday,
    year: field(d[1], 1970, 9999, "year"),
    month: field(d[2], 1, 12, "month"),
    day: field(d[3], 1, 31, "day"),
    hour: field(t[0], 0, 23, "hour"),
    minute: field(t[1], 0, 59, "minute"),
    second: Number(secondText),
    timeZone,
    oneOff: /^\d+$/.test(d[1]) && /^\d+$/.test(d[2]) && /^\d+$/.test(d[3]),
    lastYear: /^\d+$/.test(d[1]) ? Number(d[1]) : null,
  };
}

type Parts = { year: number; month: number; day: number; hour: number; minute: number; weekday: number };

const formatters = new Map<string, Intl.DateTimeFormat>();
function partsReader(zone: string | undefined): (date: Date) => Parts {
  const key = zone ?? "";
  let fmt = formatters.get(key);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat("en-US", {
      timeZone: zone,
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      weekday: "short",
    });
    formatters.set(key, fmt);
  }
  const f = fmt;
  return (date) => {
    const v: Record<string, string> = {};
    for (const p of f.formatToParts(date)) if (p.type !== "literal") v[p.type] = p.value;
    return {
      year: Number(v.year),
      month: Number(v.month),
      day: Number(v.day),
      hour: Number(v.hour),
      minute: Number(v.minute),
      weekday: DAYS.indexOf(v.weekday.toLowerCase().slice(0, 3)),
    };
  };
}

const MINUTE = 60_000;
/** Searches up to about 4 years ahead, so leap days and yearly specs resolve. */
const LIMIT_MINUTES = 4 * 366 * 24 * 60;

/** The first fire strictly after `after`, or null when there is none (a one-off in the past). */
export function nextFire(cal: Calendar, after: Date): Date | null {
  const read = partsReader(cal.timeZone);
  const offset = cal.second * 1000;
  // Minute starts (UTC minute boundaries are minute boundaries in every zone in use today).
  let cursor = Math.floor((after.getTime() - offset) / MINUTE) * MINUTE + MINUTE;
  for (let i = 0; i < LIMIT_MINUTES; i++, cursor += MINUTE) {
    const p = read(new Date(cursor));
    if (cal.lastYear !== null && p.year > cal.lastYear) return null;
    if (!(cal.day(p.day) && cal.month(p.month) && cal.year(p.year) && cal.weekday(p.weekday))) {
      // Skip towards the next local day in one go, stopping an hour short so a 23-hour DST
      // day never jumps past the next day's first minutes.
      cursor += Math.max(0, (23 - p.hour) * 60 + (59 - p.minute) - 60) * MINUTE;
      continue;
    }
    if (!cal.hour(p.hour)) {
      // Skip to the next local hour boundary in one go (local minutes: zones with :30 offsets).
      cursor += (59 - p.minute) * MINUTE;
      continue;
    }
    if (!cal.minute(p.minute)) {
      continue;
    }
    return new Date(cursor + offset);
  }
  return null;
}

const UNITS: Record<string, number> = {
  s: 1, sec: 1, second: 1, seconds: 1,
  m: 60, min: 60, minute: 60, minutes: 60,
  h: 3600, hr: 3600, hour: 3600, hours: 3600,
  d: 86400, day: 86400, days: 86400,
  w: 604800, week: 604800, weeks: 604800,
};

/** systemd time span ("15min", "1h 30min", "90", "2d") → seconds. Throws on anything else. */
export function parseSpan(text: string): number {
  const trimmed = text.trim();
  if (/^\d+$/.test(trimmed)) return Number(trimmed);
  let total = 0;
  const re = /(\d+(?:\.\d+)?)\s*([a-z]+)/gi;
  let consumed = "";
  for (let m = re.exec(trimmed); m; m = re.exec(trimmed)) {
    const unit = UNITS[m[2].toLowerCase()];
    if (!unit) throw new Error(`bad time span: ${text}`);
    total += Number(m[1]) * unit;
    consumed += m[0];
  }
  if (!total || consumed.replace(/\s+/g, "") !== trimmed.replace(/\s+/g, "")) throw new Error(`bad time span: ${text}`);
  return total;
}
