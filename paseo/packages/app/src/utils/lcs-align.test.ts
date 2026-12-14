import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { ALIGN_ADD, ALIGN_MATCH, ALIGN_REMOVE, alignSequences, type AlignOp } from "./lcs-align";
import {
  diffCases,
  digest,
  EVERYTHING,
  GOLDEN,
  MINIFIED,
  readRealFiles,
  REAL_FILE_NAMES,
  rng,
  sha256,
  SMALL_EDITS,
  type DiffDigest,
} from "./lcs-align.cases";
import { legacyBuildLineDiff } from "./lcs-align.legacy";
import { buildLineDiff } from "./tool-call-parsers";

// The previous alignment, verbatim apart from names: the O(M×N) table walk, kept here for the
// short-sequence tie tests below. The previous buildLineDiff is in lcs-align.legacy.ts; on the large
// inputs it is compared through golden digests (lcs-align.golden.mjs), so no test here walks a big
// table (that made "small edits in large real files" cross vitest's 5 s timeout on a loaded machine).
function legacyAlign<T>(a: readonly T[], b: readonly T[]): AlignOp[] {
  const m = a.length;
  const n = b.length;
  const dp: number[][] = Array.from({ length: m + 1 }, () => Array(n + 1).fill(0));
  for (let i = m - 1; i >= 0; i -= 1) {
    for (let j = n - 1; j >= 0; j -= 1) {
      dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }
  const ops: AlignOp[] = [];
  let i = 0;
  let j = 0;
  while (i < m && j < n) {
    if (a[i] === b[j]) {
      ops.push(ALIGN_MATCH);
      i += 1;
      j += 1;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      ops.push(ALIGN_REMOVE);
      i += 1;
    } else {
      ops.push(ALIGN_ADD);
      j += 1;
    }
  }
  while (i < m) {
    ops.push(ALIGN_REMOVE);
    i += 1;
  }
  while (j < n) {
    ops.push(ALIGN_ADD);
    j += 1;
  }
  return ops;
}
// ---------------------------------------------------------------------------------------------

function expectSameDiff(before: string, after: string): void {
  expect(buildLineDiff(before, after)).toEqual(legacyBuildLineDiff(before, after));
}

describe("buildLineDiff matches the old table walk exactly", () => {
  it("empty, one side empty, identical", () => {
    for (const [a, b] of [
      ["", ""],
      ["", "a\nb"],
      ["a\nb", ""],
      ["same\ntext", "same\ntext"],
      ["\n\n\n", "\n"],
      ["a\r\nb\r\n", "a\nc\n"],
    ]) {
      expectSameDiff(a, b);
    }
  });

  // The old walk's output on large inputs, computed once (__fixtures__/lcs-align/golden.json).
  const golden = JSON.parse(readFileSync(GOLDEN, "utf8")) as {
    fixtures: Record<string, string>;
    cases: Record<string, DiffDigest>;
  };
  const realFiles = readRealFiles();
  const cases = diffCases(realFiles);

  it("golden.json was made from these fixtures and covers every case", () => {
    // If this fails, the cases or fixtures changed: run `node src/utils/lcs-align.golden.mjs`.
    expect(golden.fixtures).toEqual(
      Object.fromEntries(REAL_FILE_NAMES.map((name, i) => [name, sha256(realFiles[i])])),
    );
    expect(Object.keys(golden.cases)).toEqual(cases.map((c) => c.name));
  });

  for (const group of [SMALL_EDITS, MINIFIED, EVERYTHING]) {
    it(group, () => {
      const inGroup = cases.filter((c) => c.group === group);
      expect(inGroup.length).toBeGreaterThan(0);
      for (const c of inGroup) {
        expect({ name: c.name, ...digest(buildLineDiff(c.before, c.after)) }).toEqual({
          name: c.name,
          ...golden.cases[c.name],
        });
      }
    });
  }
});

describe("alignSequences equals the table walk on every tie", () => {
  // Ops are 0/1/2, so joined strings compare exactly. One expect per test instead of three per
  // pair: ~57k deep-equal calls took 1-4 s on a loaded machine; the comparisons themselves are cheap.
  function checkAlign(a: string[], b: string[], mismatches: string[]): void {
    const expected = legacyAlign(a, b).join("");
    for (const [path, budget] of [
      ["default", undefined],
      ["table", 0],
      ["Myers", Infinity],
    ] as const) {
      const got = alignSequences(a, b, budget).join("");
      if (got !== expected && mismatches.length < 10) {
        mismatches.push(
          `${path}: [${a.join("")}] -> [${b.join("")}]: got ${got}, table walk ${expected}`,
        );
      }
    }
  }

  it("all pairs of short sequences over two letters", () => {
    const sequences: string[][] = [[]];
    for (let length = 1; length <= 6; length += 1) {
      for (let bits = 0; bits < 1 << length; bits += 1) {
        sequences.push(Array.from({ length }, (_, i) => ((bits >> i) & 1 ? "a" : "b")));
      }
    }
    let checked = 0;
    const mismatches: string[] = [];
    for (const a of sequences) {
      for (const b of sequences) {
        checkAlign(a, b, mismatches);
        checked += 1;
      }
    }
    expect(checked).toBe(127 * 127);
    expect(mismatches).toEqual([]);
  });

  it("random sequences over small alphabets (many equal-length alignments)", () => {
    const random = rng(3);
    const mismatches: string[] = [];
    for (let round = 0; round < 3000; round += 1) {
      const alphabet = 2 + Math.floor(random() * 4);
      const gen = () =>
        Array.from({ length: Math.floor(random() * 40) }, () =>
          String.fromCharCode(97 + Math.floor(random() * alphabet)),
        );
      const a = gen();
      const b = random() < 0.5 ? gen() : a.map((c) => (random() < 0.15 ? "z" : c));
      checkAlign(a, b, mismatches);
    }
    expect(mismatches).toEqual([]);
  });
});

describe("cost", () => {
  it("a 5-line edit in a 1,500-line file stores no table", () => {
    const random = rng(4);
    const base = Array.from(
      { length: 1500 },
      (_, i) => `line ${i % 97} ${Math.floor(random() * 1e6)}`,
    );
    const edited = base.slice();
    for (const at of [100, 400, 700, 1000, 1300]) edited[at] = `${edited[at]} edited`;
    const started = performance.now();
    const ops = alignSequences(base, edited);
    const elapsed = performance.now() - started;
    expect(ops.filter((op) => op === ALIGN_REMOVE).length).toBe(5);
    expect(ops.filter((op) => op === ALIGN_ADD).length).toBe(5);
    // The old table took tens of ms and ~2.25M cells here; generous bound for slow CI.
    expect(elapsed).toBeLessThan(50);
  });
});
