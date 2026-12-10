#!/usr/bin/env node
// Bundle and tarball size reporter, checked against budgets.json (contract C3, size part).
//   node test/lab/size-report.mjs [--ios-export DIR] [--web-export DIR] [--linux-tarball FILE]
//                                 [--mac-tarball FILE] [--out FILE] [--json]
// DIR is an `expo export` output folder (its _expo/static/js/<platform>/ files are summed; a .hbc is
// counted as the bundle when the export compiled to Hermes). Prints a table, writes JSON with --out,
// exits 1 if any measured size is over its ceiling.
import { readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { checkSizes, failed } from "./c3.mjs";

const LAB = import.meta.dirname;

function jsFiles(exportDir, platform) {
  const dir = join(exportDir, "_expo", "static", "js", platform);
  return readdirSync(dir)
    .filter((f) => /\.(js|hbc)$/.test(f))
    .map((f) => join(dir, f));
}

export function measure(args) {
  const sizes = {};
  const files = {};
  if (args["ios-export"]) {
    const f = jsFiles(args["ios-export"], "ios");
    sizes.iosBundleBytes = f.reduce((a, p) => a + statSync(p).size, 0);
    sizes.iosBundleGzBytes = f.reduce((a, p) => a + gzipSync(readFileSync(p), { level: 9 }).length, 0);
    files.ios = f.map((p) => p.slice(args["ios-export"].length + 1));
  }
  if (args["web-export"]) {
    const f = jsFiles(args["web-export"], "web");
    sizes.webBundleBytes = f.reduce((a, p) => a + statSync(p).size, 0);
    files.web = f.length;
  }
  if (args["linux-tarball"]) sizes.linuxTarballBytes = statSync(args["linux-tarball"]).size;
  if (args["mac-tarball"]) sizes.macTarballBytes = statSync(args["mac-tarball"]).size;
  return { sizes, files };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const argv = process.argv.slice(2);
  const args = {};
  for (let i = 0; i < argv.length; i += 1) if (argv[i].startsWith("--")) args[argv[i].slice(2)] = argv[i + 1]?.startsWith("--") || argv[i + 1] == null ? true : argv[++i];
  const budgets = JSON.parse(readFileSync(join(LAB, "budgets.json"), "utf8"));
  const { sizes, files } = measure(args);
  const checks = checkSizes(sizes, budgets);
  const mb = (n) => (n / 1e6).toFixed(2) + " MB";
  if (!checks.length) console.log("nothing measured: pass --ios-export, --web-export, --linux-tarball or --mac-tarball");
  for (const c of checks) console.log(`${c.status.padEnd(11)} ${c.key.padEnd(26)} ${mb(c.value).padStart(10)}   ceiling ${mb(c.ceiling)}, target ${mb(c.target)}`);
  const report = { kind: "size", version: 1, measuredAt: new Date().toISOString(), sizes, files, c3: checks };
  if (args.out) writeFileSync(args.out, JSON.stringify(report, null, 2) + "\n");
  if (args.json) console.log(JSON.stringify(report));
  process.exit(failed(checks).length ? 1 : 0);
}
