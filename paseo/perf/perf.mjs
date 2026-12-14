#!/usr/bin/env node
// Perf freeze gate (overhaul unit W01). See perf/README.md.
//
//   node perf/perf.mjs check                 one measurement, compared with baseline.json; exit 1 on a breach
//   node perf/perf.mjs ratchet [--runs 5]    lower baselines that got better (never raises, never re-gates)
//   node perf/perf.mjs calibrate [--runs 10] [--force]   measure N times, write baseline.json with spreads
//
// Every option: --only <regex> limits the metrics (check: a partial check, for local use only).
//
// Gates: "x1.00" (deterministic: bytes, round trips, module and dependency counts) fails on any
// increase; "x1.05" (a timing whose calibrated spread is well inside 5%) fails above 1.05 x the
// baseline; "report" (a timing too noisy to gate) is printed and never fails. No retries: a check
// that fails once has failed.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const PERF = dirname(fileURLToPath(import.meta.url));
const PASEO = resolve(PERF, "..");
const REPO = resolve(PASEO, "..");
const BASELINE = join(PERF, "baseline.json");
const TMP = join(REPO, ".test-tmp-perf");
const TIMING_GATE = 1.05;
/** A timing is gated only when its slowest calibration run is within this of the median. */
const GATEABLE_MAX_DEVIATION = 0.025;
const REQUIRED_BUILDS = [
  "packages/server/dist/server/server/exports.js",
  "packages/cli/dist/index.js",
  "packages/highlight/dist/index.js",
];

const argv = process.argv.slice(2);
const cmd = argv[0];
const opt = (name, dflt) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 ? argv[i + 1] : dflt;
};
const flag = (name) => argv.includes(`--${name}`);

function collect(label) {
  for (const rel of REQUIRED_BUILDS) {
    if (!existsSync(join(PASEO, rel))) {
      throw new Error(`missing ${rel}: build first (cd paseo && npm run build:server)`);
    }
  }
  mkdirSync(TMP, { recursive: true });
  const outFile = join(TMP, `metrics-${process.pid}.json`);
  rmSync(outFile, { force: true });
  const t0 = Date.now();
  const r = spawnSync(
    process.execPath,
    [
      join(PASEO, "node_modules/vitest/vitest.mjs"),
      "run",
      "--config",
      "perf/vitest.perf.config.ts",
    ],
    {
      cwd: PASEO,
      encoding: "utf8",
      env: {
        ...process.env,
        PERF_OUT: outFile,
        ...(opt("only") ? { PERF_ONLY: opt("only") } : {}),
      },
      maxBuffer: 64 * 1024 * 1024,
    },
  );
  if (r.status !== 0 || !existsSync(outFile)) {
    process.stderr.write(r.stdout.slice(-6000) + r.stderr.slice(-6000));
    throw new Error(`collector failed (exit ${r.status})`);
  }
  const metrics = JSON.parse(readFileSync(outFile, "utf8"));
  rmSync(outFile, { force: true });
  console.error(
    `[perf] ${label}: ${Object.keys(metrics).length} metrics in ${((Date.now() - t0) / 1000).toFixed(1)} s`,
  );
  return metrics;
}

const median = (xs) => {
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};
const pct = (x) => `${(x * 100).toFixed(1)}%`;
const fmt = (v, unit) =>
  unit === "ms" && !Number.isInteger(v) ? `${v.toFixed(3)} ms` : `${v} ${unit}`;
const loadBaseline = () => JSON.parse(readFileSync(BASELINE, "utf8"));
const saveBaseline = (b) => writeFileSync(BASELINE, `${JSON.stringify(b, null, 2)}\n`);

function ratioOf(c, b) {
  if (b === 0) return c === 0 ? 1 : Infinity;
  return c / b;
}

/** One metric against its baseline: [status, failure message or null]. */
function judge(id, b, c) {
  if (!c) return ["FAIL", `${id}: not measured`];
  const added = b.list ? (c.list ?? []).filter((x) => !b.list.includes(x)) : [];
  if (added.length) return ["FAIL", `${id}: new ${added.join(", ")}`];
  if (b.gate === "report") return ["report", null];
  const limit = b.gate === "x1.05" ? b.value * TIMING_GATE : b.value;
  if (c.value > limit)
    return ["FAIL", `${id}: ${fmt(c.value, b.unit)} > ${b.gate} of ${fmt(b.value, b.unit)}`];
  if (c.value < b.value && b.gate === "x1.00") return ["ok (lower: perf:ratchet)", null];
  return ["ok", null];
}

function check() {
  const base = loadBaseline();
  const cur = collect("check");
  const only = opt("only") ? new RegExp(opt("only")) : null;
  const fails = [];
  const rows = [];
  for (const [id, b] of Object.entries(base.metrics)) {
    if (only && !only.test(id)) continue;
    const c = cur[id];
    const [status, failure] = judge(id, b, c);
    if (failure) fails.push(failure);
    if (c)
      rows.push([
        id,
        b.gate,
        fmt(b.value, b.unit),
        fmt(c.value, b.unit),
        `x${ratioOf(c.value, b.value).toFixed(3)}`,
        status,
      ]);
  }
  for (const id of Object.keys(cur)) {
    if (!base.metrics[id])
      fails.push(`${id}: measured but not in baseline.json (run perf:calibrate)`);
  }
  const w = [0, 1, 2, 3, 4].map((i) => Math.max(...rows.map((r) => r[i].length)));
  for (const r of rows) console.log(r.map((x, i) => (i < 5 ? x.padEnd(w[i]) : x)).join("  "));
  if (fails.length) {
    console.log(`\nperf:check FAILED (${fails.length}):\n  ${fails.join("\n  ")}`);
    return 1;
  }
  const gated = rows.filter((r) => r[1] !== "report").length;
  console.log(`\nperf:check passed: ${gated} gated, ${rows.length - gated} report-only`);
  return 0;
}

function runMany(n) {
  const runs = [];
  for (let i = 0; i < n; i += 1) runs.push(collect(`run ${i + 1}/${n}`));
  const ids = Object.keys(runs[0]);
  const stats = {};
  for (const id of ids) {
    const values = runs.map((r) => {
      if (!r[id]) throw new Error(`${id} missing from a run`);
      return r[id].value;
    });
    const m = runs[0][id];
    if (m.kind !== "timing") {
      const lists = new Set(runs.map((r) => JSON.stringify(r[id].list ?? null)));
      if (new Set(values).size !== 1 || lists.size !== 1) {
        throw new Error(`${id} is meant to be deterministic but varied: ${values.join(", ")}`);
      }
    }
    const med = median(values);
    stats[id] = {
      ...m,
      values,
      median: Number(med.toFixed(4)),
      min: Math.min(...values),
      max: Math.max(...values),
      maxDeviation: med === 0 ? 0 : (Math.max(...values) - med) / med,
      spread: med === 0 ? 0 : (Math.max(...values) - Math.min(...values)) / med,
    };
  }
  return stats;
}

function calibrate() {
  if (existsSync(BASELINE) && !flag("force")) {
    throw new Error(
      "baseline.json exists: perf:ratchet lowers it; --force re-calibrates (a raise is a reviewed change)",
    );
  }
  const n = Number(opt("runs", "10"));
  const stats = runMany(n);
  const metrics = {};
  for (const [id, s] of Object.entries(stats)) {
    let gate = "x1.00";
    if (s.kind === "timing") gate = s.maxDeviation <= GATEABLE_MAX_DEVIATION ? "x1.05" : "report";
    metrics[id] = {
      gate,
      value: s.median,
      unit: s.unit,
      kind: s.kind,
      what: s.what,
      ...(s.list ? { list: s.list } : {}),
      ...(s.kind === "timing"
        ? {
            calibration: {
              runs: n,
              min: s.min,
              max: s.max,
              spreadPct: Number((s.spread * 100).toFixed(1)),
              slowestOverMedianPct: Number((s.maxDeviation * 100).toFixed(1)),
            },
          }
        : {}),
    };
    console.log(
      `${id.padEnd(28)} ${gate.padEnd(7)} median ${fmt(s.median, s.unit)}${s.kind === "timing" ? `  spread ${pct(s.spread)}  slowest +${pct(s.maxDeviation)}` : ""}`,
    );
  }
  saveBaseline({
    $comment:
      "perf freeze baseline (paseo/perf/README.md). x1.00: no increase; x1.05: timing median, no more than 5% slower; report: printed, not enforced. Lower with perf:ratchet only.",
    timingGate: TIMING_GATE,
    gateableMaxDeviation: GATEABLE_MAX_DEVIATION,
    calibratedAt: new Date().toISOString().slice(0, 10),
    metrics,
  });
  console.log(`\nwrote ${BASELINE}`);
  return 0;
}

function ratchet() {
  const base = loadBaseline();
  const n = Number(opt("runs", "5"));
  const stats = runMany(n);
  const only = opt("only") ? new RegExp(opt("only")) : null;
  let changed = 0;
  for (const [id, b] of Object.entries(base.metrics)) {
    if (only && !only.test(id)) continue;
    const s = stats[id];
    if (!s) throw new Error(`${id} not measured`);
    if (s.median < b.value) {
      console.log(`${id}: ${fmt(b.value, b.unit)} -> ${fmt(s.median, b.unit)}`);
      b.value = s.median;
      changed += 1;
    }
    if (
      b.list &&
      s.list &&
      s.list.every((x) => b.list.includes(x)) &&
      s.list.length < b.list.length
    ) {
      console.log(`${id}: list ${b.list.length} -> ${s.list.length}`);
      b.list = s.list;
      changed += 1;
    }
  }
  if (changed) saveBaseline(base);
  console.log(changed ? `\nlowered ${changed} baseline value(s)` : "nothing to lower");
  return 0;
}

try {
  const commands = { check, ratchet, calibrate };
  if (!commands[cmd]) {
    console.error("usage: perf.mjs check|ratchet|calibrate [--runs N] [--only REGEX] [--force]");
    process.exit(2);
  }
  process.exit(commands[cmd]());
} catch (err) {
  console.error(`perf: ${err.message}`);
  process.exit(1);
}
