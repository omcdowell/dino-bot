#!/usr/bin/env node
// Merges the results of one commit's run split over sim slots (run.sh --shards N) into one results
// folder, as a single run would have written it: results.json (journeys, checks, screens, errors and
// counts), summary.txt, the screens and logs. Strict: a shard that did not finish, ran another
// commit or has no results.json is an error in the merged results, so it can never read as a pass.
//
//   node test/ios-sim/merge-shards.mjs --out <dir> --shard <dir>:<exit code>:<ids> ...
// Prints the merged exit code (0 pass, 1 fail, 75 not run, 2 connection problem).
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";

/** Splits ids into n lists of about equal expected time (longest first onto the lightest list). */
export function splitIds(ids, n, weights = WEIGHTS) {
  const lists = Array.from({ length: n }, () => ({ ids: [], w: 0 }));
  const order = [...ids].sort((a, b) => (weights[b] ?? 100) - (weights[a] ?? 100));
  for (const id of order) {
    const l = lists.reduce((m, x) => (x.w < m.w ? x : m));
    l.ids.push(id);
    l.w += weights[id] ?? 100;
  }
  return lists.map((l) => ids.filter((id) => l.ids.includes(id))).filter((l) => l.length);
}

// Seconds each took on 12 Dec (b1858e3c6784); an unknown id counts 100.
export const WEIGHTS = {
  J2: 115, J3: 180, J4: 180, "steer-order": 146, "phone-store": 255, mermaid: 106, "group-chat": 86,
  "usage-sheet-keyboard": 115, "home-sheets": 161, "codex-picker": 73, "reconnect-timing": 95,
  "chat-search-history": 56, "dictation-restart": 124, "group-dictation-restart": 70, "composer-overlap": 90,
};

/** @param {{ dir: string, code: number, ids: string[] }[]} shards */
export function mergeShards(shards, out) {
  mkdirSync(join(out, "screens"), { recursive: true });
  const merged = { startedAt: null, finishedAt: null, journeys: [], checks: [], screens: [], errors: [], shards: [] };
  let commit = null;
  const codes = [];
  shards.forEach((s, i) => {
    const tag = `shard ${i + 1}`;
    codes.push(s.code);
    const resFile = join(s.dir, "results.json");
    let r = null;
    try { r = JSON.parse(readFileSync(resFile, "utf8")); } catch {}
    let tools = null;
    try { tools = JSON.parse(readFileSync(join(s.dir, "tools.json"), "utf8")); } catch {}
    merged.shards.push({ ids: s.ids, exit: s.code, summary: existsSync(join(s.dir, "summary.txt")) ? readFileSync(join(s.dir, "summary.txt"), "utf8").split("\n")[0] : null, slot: tools?.slot ?? null, app: tools?.app ?? null });
    if (tools?.commit) {
      if (commit && commit !== tools.commit) merged.errors.push(`${tag} ran ${tools.commit}, not ${commit}`);
      commit ??= tools.commit;
    }
    // Every file of the shard, under a per-shard prefix for logs; screens merged by name (home is
    // taken by every shard: the first one's stays).
    for (const f of readdirSync(s.dir)) {
      if (f === "screens") {
        for (const p of readdirSync(join(s.dir, "screens"))) {
          if (!existsSync(join(out, "screens", p))) cpSync(join(s.dir, "screens", p), join(out, "screens", p));
        }
      } else if (f === "tools.json") {
        if (i === 0) cpSync(join(s.dir, f), join(out, f));
      } else if (!["results.json", "summary.txt", "exit"].includes(f)) {
        cpSync(join(s.dir, f), join(out, `shard${i + 1}`, f), { recursive: true });
      }
    }
    if (!r) {
      merged.errors.push(`${tag} (${s.ids.join(",")}) has no results.json (exit ${s.code})`);
      return;
    }
    merged.startedAt = [merged.startedAt, r.startedAt].filter(Boolean).sort()[0] ?? null;
    merged.finishedAt = [merged.finishedAt, r.finishedAt].filter(Boolean).sort().at(-1) ?? null;
    merged.journeys.push(...r.journeys);
    merged.checks.push(...r.checks);
    for (const sc of r.screens) if (!merged.screens.some((x) => x.name === sc.name)) merged.screens.push(sc);
    merged.errors.push(...r.errors.map((e) => `${tag}: ${e}`));
    const ran = new Set([...r.journeys, ...r.checks].map((x) => x.id));
    for (const id of s.ids) if (!ran.has(id)) merged.errors.push(`${tag}: ${id} did not run`);
  });
  const fails = [
    ...merged.journeys.filter((x) => !x.ok).map((x) => `${x.id}: ${x.failures[0]}`),
    ...merged.checks.filter((x) => !x.ok).map((x) => `${x.id}: ${x.failures[0]}`),
    ...merged.screens.filter((s) => s.compare && !s.compare.ok).map((s) => `screen ${s.name}: ${s.compare.reason}`),
    ...merged.screens.filter((s) => s.text && !s.text.ok).map((s) => `text ${s.name}: ${s.text.issues.map((i) => `${i.kind} "${i.text.slice(0, 40)}"`).join(", ")}`),
    ...merged.errors.map((e) => `error: ${e.split("\n")[0]}`),
  ];
  merged.ok = fails.length === 0;
  merged.counts = {
    journeys: `${merged.journeys.filter((x) => x.ok).length}/${merged.journeys.length}`,
    checks: `${merged.checks.filter((x) => x.ok).length}/${merged.checks.length}`,
    screens: `${merged.screens.filter((s) => s.compare?.ok).length}/${merged.screens.length}`,
    text: `${merged.screens.filter((s) => s.text?.ok).length}/${merged.screens.length}`,
  };
  // Exit: a shard that could not run (2, 75) makes the whole not run, unless another shard failed.
  let code = merged.ok ? 0 : 1;
  if (codes.some((c) => c !== 0 && c !== 1)) code = merged.journeys.concat(merged.checks).some((x) => !x.ok) ? 1 : codes.includes(2) ? 2 : 75;
  if (code === 0 && codes.some((c) => c !== 0)) code = 1;
  const c = merged.counts;
  const summary = code === 0
    ? `ios-sim ok: journeys ${c.journeys}, checks ${c.checks}, screens ${c.screens}, text ${c.text} (${shards.length} shards)`
    : code === 1
      ? `ios-sim FAILED (${fails.length}): ${fails.slice(0, 3).join(" | ")}${fails.length > 3 ? " | ..." : ""}`
      : `ios-sim SKIPPED: a shard did not run (${merged.shards.map((s) => `${s.exit}: ${s.summary ?? "?"}`).join("; ")})`;
  writeFileSync(join(out, "results.json"), `${JSON.stringify(merged, null, 2)}\n`);
  writeFileSync(join(out, "summary.txt"), `${summary}\n${fails.map((f) => `  ${f}`).join("\n")}\n`);
  writeFileSync(join(out, "exit"), `${code}\n`);
  return code;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const { values: a } = parseArgs({ options: { out: { type: "string" }, shard: { type: "string", multiple: true }, split: { type: "string" }, n: { type: "string" } } });
  if (a.split) {
    // --split <ids,...> --n <shards>: prints one comma-separated list per line.
    for (const l of splitIds(a.split.split(",").filter(Boolean), Number(a.n ?? 2))) console.log(l.join(","));
    process.exit(0);
  }
  const shards = (a.shard ?? []).map((s) => {
    const [dir, code, ids] = s.split(":");
    return { dir, code: Number(code), ids: (ids ?? "").split(",").filter(Boolean) };
  });
  console.log(mergeShards(shards, a.out));
}
