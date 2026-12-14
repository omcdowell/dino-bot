// The inputs of lcs-align.test.ts's "buildLineDiff matches the old table walk exactly" cases, shared
// with lcs-align.golden.mjs (which runs the old O(M×N) walk on them ONCE and writes
// __fixtures__/lcs-align/golden.json). Test support only, not app code.
//
// The "real files" are frozen copies of four app sources (__fixtures__/lcs-align/*.txt, taken
// 14 Dec 2026), so the cases do not change when the app does. Plain TypeScript, no relative
// imports, so Node runs it directly (type stripping).
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

export const FIXTURES = fileURLToPath(new URL("./__fixtures__/lcs-align/", import.meta.url));
export const GOLDEN = `${FIXTURES}golden.json`;
export const REAL_FILE_NAMES = [
  "utils_tool-call-parsers.ts.txt",
  "components_tool-call-details.tsx.txt",
  "composer_index.tsx.txt",
  "styles_theme.ts.txt",
];

export function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

export function readRealFiles(): string[] {
  return REAL_FILE_NAMES.map((name) => readFileSync(`${FIXTURES}${name}`, "utf8"));
}

// Deterministic PRNG (mulberry32) so a failure always reproduces.
export function rng(seed: number): () => number {
  let t = seed >>> 0;
  return () => {
    t = (t + 0x6d2b79f5) >>> 0;
    let r = Math.imul(t ^ (t >>> 15), 1 | t);
    r = (r + Math.imul(r ^ (r >>> 7), 61 | r)) ^ r;
    return ((r ^ (r >>> 14)) >>> 0) / 4294967296;
  };
}

export function editLines(text: string, random: () => number, edits: number): string {
  const lines = text.split("\n");
  for (let e = 0; e < edits; e += 1) {
    const at = Math.floor(random() * lines.length);
    const kind = Math.floor(random() * 6);
    if (kind === 0) lines[at] = `${lines[at]} // changed ${e}`;
    else if (kind === 1) lines.splice(at, 1);
    else if (kind === 2) lines.splice(at, 0, `const inserted${e} = ${e};`);
    else if (kind === 3)
      lines.splice(at, 0, "", "}"); // common lines: many equal-length choices
    else if (kind === 4) lines[at] = lines[at].replace(/\w+/, "renamed");
    else {
      // move a small block
      const block = lines.splice(at, 3);
      lines.splice(Math.floor(random() * lines.length), 0, ...block);
    }
  }
  return lines.join("\n");
}

export const SMALL_EDITS = "small edits in large real files";
export const MINIFIED = "one long minified line with small changes (word diff)";
export const EVERYTHING = "everything changed";

export interface DiffCase {
  group: string;
  name: string;
  before: string;
  after: string;
}

/** Every case, in a fixed order (the same inputs the tests built from the live sources before). */
export function diffCases(realFiles: string[] = readRealFiles()): DiffCase[] {
  const cases: DiffCase[] = [];
  const small = rng(1);
  realFiles.forEach((file, f) => {
    for (const edits of [1, 3, 5, 12, 40]) {
      cases.push({
        group: SMALL_EDITS,
        name: `${REAL_FILE_NAMES[f]} ${edits} edits`,
        before: file,
        after: editLines(file, small, edits),
      });
    }
  });
  const word = rng(2);
  const minified = realFiles[0].replace(/\s+/g, " ");
  for (let round = 0; round < 6; round += 1) {
    const words = minified.split(" ");
    for (let e = 0; e < 1 + round * 3; e += 1) {
      const at = Math.floor(word() * words.length);
      words[at] = word() < 0.5 ? "x" : `${words[at]}_${e}`;
    }
    cases.push({
      group: MINIFIED,
      name: `minified round ${round}`,
      before: minified,
      after: words.join(" "),
    });
  }
  const file = realFiles[1];
  cases.push({ group: EVERYTHING, name: "upper-cased", before: file, after: file.toUpperCase() });
  cases.push({
    group: EVERYTHING,
    name: "lines reversed",
    before: file,
    after: file.split("\n").toReversed().join("\n"),
  });
  cases.push({
    group: EVERYTHING,
    name: "two different files",
    before: realFiles[0],
    after: realFiles[1],
  });
  return cases;
}

export interface DiffDigest {
  lines: number;
  adds: number;
  removes: number;
  withSegments: number;
  sha256: string;
}

/** A diff in a few numbers plus the sha256 of its JSON: equal digests = the same lines and segments. */
export function digest(diff: ReadonlyArray<{ type: string; segments?: unknown }>): DiffDigest {
  return {
    lines: diff.length,
    adds: diff.filter((line) => line.type === "add").length,
    removes: diff.filter((line) => line.type === "remove").length,
    withSegments: diff.filter((line) => line.segments !== undefined).length,
    sha256: sha256(JSON.stringify(diff)),
  };
}
