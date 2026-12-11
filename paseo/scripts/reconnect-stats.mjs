#!/usr/bin/env node
// Reconnect timing summary: median and p90 per phase, split by trigger and transport.
//
//   node scripts/reconnect-stats.mjs <file.jsonl> [more files] [--since 7d] [--json]
//
// The daemon writes the app's records to `<paseo home>/diagnostics/reconnect-timing.jsonl` (the
// older half, once rotated, is `reconnect-timing.jsonl.1`: pass both to see everything). Records
// are deduplicated by id. Phases are ms from the trigger; segments are the gaps between phases.

import { readFileSync } from "node:fs";
import { isMainModule } from "./is-main-module.mjs";

export const PHASES = ["dead", "attempt", "ws", "e2ee", "hello", "data", "ui", "verify"];
export const SEGMENTS = [
  ["attempt", "ws", "tcp+ws"],
  ["ws", "e2ee", "e2ee"],
  ["e2ee", "hello", "hello"],
  ["hello", "data", "first data"],
  ["hello", "ui", "screen"],
  ["dead", "hello", "dead→hello"],
];

/** Parses JSONL text; bad lines are skipped and counted. */
export function parseRecords(text) {
  const records = [];
  let bad = 0;
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    try {
      const value = JSON.parse(line);
      if (value && typeof value.id === "string") records.push(value);
      else bad += 1;
    } catch {
      bad += 1;
    }
  }
  return { records, bad };
}

/** The last copy of each id wins (an upload retried after a lost answer sends a record twice). */
export function dedupe(records) {
  const byId = new Map();
  for (const record of records) byId.set(record.id, record);
  return [...byId.values()];
}

/** Nearest-rank percentile of a sorted array. */
export function percentile(sorted, p) {
  if (sorted.length === 0) return null;
  const rank = Math.ceil((p / 100) * sorted.length);
  return sorted[Math.min(sorted.length, Math.max(1, rank)) - 1];
}

function stat(values) {
  const sorted = values.filter((v) => typeof v === "number" && Number.isFinite(v));
  sorted.sort((a, b) => a - b);
  return { n: sorted.length, median: percentile(sorted, 50), p90: percentile(sorted, 90) };
}

/** Median/p90 of every phase and segment, and the outcome counts, for one group of records. */
export function summarise(records) {
  const outcomes = {};
  for (const record of records) outcomes[record.outcome] = (outcomes[record.outcome] ?? 0) + 1;
  const phases = {};
  for (const phase of PHASES) {
    const s = stat(records.map((record) => record.ph?.[phase]));
    if (s.n > 0) phases[phase] = s;
  }
  const segments = {};
  for (const [from, to, label] of SEGMENTS) {
    const s = stat(
      records.map((record) => {
        const a = record.ph?.[from];
        const b = record.ph?.[to];
        return typeof a === "number" && typeof b === "number" ? b - a : undefined;
      }),
    );
    if (s.n > 0) segments[label] = s;
  }
  return { n: records.length, outcomes, phases, segments };
}

/** Groups: all, each trigger, each transport, each trigger × transport. */
export function groupRecords(records) {
  const groups = new Map([["all", records]]);
  const add = (key, record) => {
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(record);
  };
  for (const record of records) add(`trigger=${record.trigger}`, record);
  for (const record of records) add(`transport=${record.transport}`, record);
  for (const record of records) add(`${record.trigger} × ${record.transport}`, record);
  return groups;
}

export function parseSince(value, now = Date.now()) {
  const match = /^(\d+(?:\.\d+)?)([mhd])$/.exec(value ?? "");
  if (!match) throw new Error(`--since wants e.g. 30m, 12h or 7d, not "${value}"`);
  const unit = { m: 60_000, h: 3_600_000, d: 86_400_000 }[match[2]];
  return now - Number(match[1]) * unit;
}

function fmt(s) {
  if (!s) return "-";
  return `${s.median} / ${s.p90} (n=${s.n})`;
}

export function formatReport(groups) {
  const out = [];
  for (const [name, records] of groups) {
    const summary = summarise(records);
    const outcomes = Object.entries(summary.outcomes)
      .map(([k, v]) => `${k} ${v}`)
      .join(", ");
    out.push(`== ${name}: ${summary.n} records (${outcomes})`);
    out.push(`  ${"phase (ms from trigger)".padEnd(24)} median / p90`);
    for (const [phase, s] of Object.entries(summary.phases)) {
      out.push(`  ${phase.padEnd(24)} ${fmt(s)}`);
    }
    out.push(`  ${"segment (ms)".padEnd(24)} median / p90`);
    for (const [label, s] of Object.entries(summary.segments)) {
      out.push(`  ${label.padEnd(24)} ${fmt(s)}`);
    }
    out.push("");
  }
  return out.join("\n");
}

function main(argv) {
  const files = [];
  let since = null;
  let json = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--since") since = parseSince(argv[(i += 1)]);
    else if (arg === "--json") json = true;
    else if (arg === "--help" || arg === "-h") {
      process.stdout.write(
        "usage: node scripts/reconnect-stats.mjs <reconnect-timing.jsonl> [.jsonl.1] [--since 7d] [--json]\n",
      );
      return 0;
    } else files.push(arg);
  }
  if (files.length === 0) {
    process.stderr.write(
      "Give the file: <paseo home>/diagnostics/reconnect-timing.jsonl (see --help)\n",
    );
    return 2;
  }
  let all = [];
  let bad = 0;
  for (const file of files) {
    const parsed = parseRecords(readFileSync(file, "utf8"));
    all = all.concat(parsed.records);
    bad += parsed.bad;
  }
  let records = dedupe(all);
  if (since !== null) records = records.filter((record) => Date.parse(record.at) >= since);
  const groups = groupRecords(records);
  if (json) {
    const result = {};
    for (const [name, group] of groups) result[name] = summarise(group);
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  } else {
    if (bad > 0) process.stdout.write(`(${bad} unreadable lines skipped)\n`);
    process.stdout.write(formatReport(groups));
  }
  return 0;
}

if (isMainModule(import.meta.url)) process.exitCode = main(process.argv.slice(2));
