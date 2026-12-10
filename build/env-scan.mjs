#!/usr/bin/env node
// Every environment variable the product code reads, found by scanning the tracked sources.
// Used by `build/config-doc.mjs` (the generated list in docs/config.md) and by
// test/config-schema.test.mjs (contract: every variable read is listed in lib/env-registry.json).
//
//   node build/env-scan.mjs            -> JSON {NAME: [files...]} on stdout
//
// What counts as a read:
//   JS/TS: process.env.NAME, process.env["NAME"], env.NAME / env?.NAME / env["NAME"] (any object
//          called env, Env or *Env), and "NAME" string literals in lists named *ENV_KEYS* (the
//          daemon's own key lists), and "NAME" assigned to a constant named *_ENV, *_ENV_KEY or *_ENV_NAME
//          (read later as env[ENGINE_IDLE_ENV]);
//   shell: ${NAME...} and $NAME for names with a product prefix (DINOBOT_, PASEO_, OPTCHAT_), so
//          a script's own local variables are not counted.
// Tests, fixtures, docs and vendored code are not product code and are skipped.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

const CODE = /\.(m?[jt]sx?|cjs|cts|mts)$/;
const SHELL = /(\.sh|(^|\/)install\.sh)$/;
const SKIP = [
  /(^|\/)(test|tests|__tests__|e2e|__golden__|__fixtures__|fixtures|mocks?|testing|test-utils|scripts\/test)\//,
  /\.(test|spec|e2e|smoke)\.[a-z]+$/,
  /(^|\/)vitest[^/]*\.[a-z]+$/,
  /(^|\/)playwright[^/]*\.[a-z]+$/,
  /\.d\.ts$/,
  /\.gen\.[a-z]+$/,
  /(^|\/)(node_modules|dist|vendor|generated)\//,
  /^paseo\/public-docs\//,
  /^paseo\/plugin-examples\//,
  /^(paseo\/)?docs\/perf\//, // private benchmark scripts (public-exclude.txt): not product code, not in the public tree
  /^build\/env-scan\.mjs$/, // this file: its comments show the patterns
];
const NAME = /([A-Z][A-Z0-9]*_[A-Z0-9_]*[A-Z0-9]|[A-Z]{2,}[0-9]*)(?![A-Za-z0-9_])/y;
const QUOTED = /\s*["'`]([A-Z][A-Z0-9]*_[A-Z0-9_]*[A-Z0-9]|[A-Z]{2,}[0-9]*)["'`]\s*\]/y;
// Anchors: "env" / "Env" followed by . ?. [ or ?.[ ; the object name and the key are checked around it
// (one linear pass: a regex with the object name in it backtracks on every word of a big file).
const ANCHOR = /[eE]nv(\?\.\[|\?\.|\.|\[)/g;
const OBJECT = /^(?:env|Env|[a-z][A-Za-z]*Env)$/;

function jsReads(text, add) {
  for (const m of text.matchAll(ANCHOR)) {
    let start = m.index;
    while (start > 0 && /[A-Za-z0-9_$]/.test(text[start - 1])) start--;
    if (!OBJECT.test(text.slice(start, m.index + 3))) continue;
    const at = m.index + m[0].length;
    const re = m[1].endsWith("[") ? QUOTED : NAME;
    re.lastIndex = at;
    const k = re.exec(text);
    if (k) add(k[1]);
  }
}
const ENV_CONST = /\b(?:const|let)\s+[A-Z][A-Z0-9_]*_ENV(?:_KEY|_NAME)?\s*(?::[^=]+)?=\s*["'`]([A-Z][A-Z0-9]*_[A-Z0-9_]*[A-Z0-9])["'`]/g;
const SH_PATTERN = /\$\{?((?:DINOBOT|PASEO|OPTCHAT)_[A-Z0-9_]*[A-Z0-9])/g;
// Constants that look like env reads but are not (env.X used as a value of something else).
const NOT_ENV = new Set(["PI_ENV"]);

export function productFiles(root = ROOT) {
  const out = execFileSync("git", ["ls-files"], { cwd: root, encoding: "utf8", maxBuffer: 64 << 20 });
  return out.split("\n").filter((f) => f && (CODE.test(f) || SHELL.test(f)) && !SKIP.some((re) => re.test(f)));
}

/** -> Map NAME -> sorted file list. */
export function scanEnv(root = ROOT, files = productFiles(root)) {
  const found = new Map();
  const add = (name, file) => {
    if (NOT_ENV.has(name)) return;
    if (!found.has(name)) found.set(name, new Set());
    found.get(name).add(file);
  };
  for (const file of files) {
    let text;
    try {
      text = readFileSync(join(root, file), "utf8");
    } catch {
      continue; // listed but deleted in the working tree
    }
    if (SHELL.test(file)) {
      for (const m of text.matchAll(SH_PATTERN)) add(m[1], file);
      continue;
    }
    jsReads(text, (name) => add(name, file));
    // Name constants: const ENGINE_IDLE_ENV = "DINOBOT_ENGINE_IDLE_MINUTES", read later as env[ENGINE_IDLE_ENV].
    for (const m of text.matchAll(ENV_CONST)) add(m[1], file);
    // Key lists: const X_ENV_KEYS = [ "A", "B" ] (the daemon's DAEMON_SETTING_ENV_KEYS and friends).
    if (!text.includes("ENV_KEYS")) continue;
    for (const m of text.matchAll(/\b[A-Z_]*ENV_KEYS[A-Z_]*\s*(?::[^=]+)?=\s*\[([^\]]*)\]/g)) {
      for (const s of m[1].matchAll(/["'`]([A-Z][A-Z0-9_]+)["'`]/g)) add(s[1], file);
    }
  }
  return new Map([...found.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => [k, [...v].sort()]));
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  process.stdout.write(`${JSON.stringify(Object.fromEntries(scanEnv()), null, 2)}\n`);
}
