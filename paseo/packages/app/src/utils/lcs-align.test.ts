import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { ALIGN_ADD, ALIGN_MATCH, ALIGN_REMOVE, alignSequences, type AlignOp } from "./lcs-align";
import { buildLineDiff, type DiffLine, type DiffSegment } from "./tool-call-parsers";

// ---------------------------------------------------------------------------------------------
// The previous implementation, verbatim apart from names: the O(M×N) table walk. The new diff
// must give exactly the same lines and word segments.
function legacySplitIntoLines(text: string): string[] {
  if (!text) {
    return [];
  }
  return text.replace(/\r\n/g, "\n").split("\n");
}

function legacySplitIntoWords(text: string): string[] {
  const result: string[] = [];
  let current = "";
  let inWord = false;
  for (const char of text) {
    const isWordChar = /\w/.test(char);
    if (isWordChar) {
      if (!inWord && current) {
        result.push(current);
        current = "";
      }
      inWord = true;
      current += char;
    } else {
      if (inWord && current) {
        result.push(current);
        current = "";
      }
      inWord = false;
      current += char;
    }
  }
  if (current) {
    result.push(current);
  }
  return result;
}

function legacyWordLevelDiff(
  oldLine: string,
  newLine: string,
): { oldSegments: DiffSegment[]; newSegments: DiffSegment[] } {
  const oldWords = legacySplitIntoWords(oldLine);
  const newWords = legacySplitIntoWords(newLine);
  const m = oldWords.length;
  const n = newWords.length;
  const dp: number[][] = Array.from({ length: m + 1 }, () => Array(n + 1).fill(0));
  for (let i = m - 1; i >= 0; i -= 1) {
    for (let j = n - 1; j >= 0; j -= 1) {
      if (oldWords[i] === newWords[j]) {
        dp[i][j] = dp[i + 1][j + 1] + 1;
      } else {
        dp[i][j] = Math.max(dp[i + 1][j], dp[i][j + 1]);
      }
    }
  }
  const oldInLCS = new Set<number>();
  const newInLCS = new Set<number>();
  let i = 0;
  let j = 0;
  while (i < m && j < n) {
    if (oldWords[i] === newWords[j]) {
      oldInLCS.add(i);
      newInLCS.add(j);
      i += 1;
      j += 1;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      i += 1;
    } else {
      j += 1;
    }
  }
  const buildSegments = (words: string[], inLCS: Set<number>): DiffSegment[] => {
    if (words.length === 0) return [];
    const segments: DiffSegment[] = [];
    let currentText = "";
    let currentChanged: boolean | null = null;
    for (let idx = 0; idx < words.length; idx++) {
      const word = words[idx];
      const changed = !inLCS.has(idx);
      if (currentChanged === null) {
        currentText = word;
        currentChanged = changed;
      } else if (changed === currentChanged) {
        currentText += word;
      } else {
        segments.push({ text: currentText, changed: currentChanged });
        currentText = word;
        currentChanged = changed;
      }
    }
    if (currentText) {
      segments.push({ text: currentText, changed: currentChanged ?? false });
    }
    return segments;
  };
  return {
    oldSegments: buildSegments(oldWords, oldInLCS),
    newSegments: buildSegments(newWords, newInLCS),
  };
}

function legacyBuildLineDiff(originalText: string, updatedText: string): DiffLine[] {
  const originalLines = legacySplitIntoLines(originalText);
  const updatedLines = legacySplitIntoLines(updatedText);
  if (originalLines.length === 0 && updatedLines.length === 0) {
    return [];
  }
  const m = originalLines.length;
  const n = updatedLines.length;
  const dp: number[][] = Array.from({ length: m + 1 }, () => Array(n + 1).fill(0));
  for (let i = m - 1; i >= 0; i -= 1) {
    for (let j = n - 1; j >= 0; j -= 1) {
      if (originalLines[i] === updatedLines[j]) {
        dp[i][j] = dp[i + 1][j + 1] + 1;
      } else {
        dp[i][j] = Math.max(dp[i + 1][j], dp[i][j + 1]);
      }
    }
  }
  const diff: DiffLine[] = [];
  let i = 0;
  let j = 0;
  while (i < m && j < n) {
    if (originalLines[i] === updatedLines[j]) {
      diff.push({ type: "context", content: ` ${originalLines[i]}` });
      i += 1;
      j += 1;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      diff.push({ type: "remove", content: `-${originalLines[i]}` });
      i += 1;
    } else {
      diff.push({ type: "add", content: `+${updatedLines[j]}` });
      j += 1;
    }
  }
  while (i < m) {
    diff.push({ type: "remove", content: `-${originalLines[i]}` });
    i += 1;
  }
  while (j < n) {
    diff.push({ type: "add", content: `+${updatedLines[j]}` });
    j += 1;
  }
  for (let idx = 0; idx < diff.length - 1; idx++) {
    const curr = diff[idx];
    const next = diff[idx + 1];
    if (curr.type === "remove" && next.type === "add") {
      const { oldSegments, newSegments } = legacyWordLevelDiff(
        curr.content.slice(1),
        next.content.slice(1),
      );
      curr.segments = oldSegments;
      next.segments = newSegments;
    }
  }
  return diff;
}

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

// Deterministic PRNG (mulberry32) so a failure always reproduces.
function rng(seed: number): () => number {
  let t = seed >>> 0;
  return () => {
    t = (t + 0x6d2b79f5) >>> 0;
    let r = Math.imul(t ^ (t >>> 15), 1 | t);
    r = (r + Math.imul(r ^ (r >>> 7), 61 | r)) ^ r;
    return ((r ^ (r >>> 14)) >>> 0) / 4294967296;
  };
}

// Real source files from this app as the "file being edited".
const SRC = path.resolve(__dirname, "..");
const REAL_FILES = [
  "utils/tool-call-parsers.ts",
  "components/tool-call-details.tsx",
  "composer/index.tsx",
  "styles/theme.ts",
].map((file) => readFileSync(path.join(SRC, file), "utf8"));

function editLines(text: string, random: () => number, edits: number): string {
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

  it("small edits in large real files", () => {
    const random = rng(1);
    for (const file of REAL_FILES) {
      for (const edits of [1, 3, 5, 12, 40]) {
        expectSameDiff(file, editLines(file, random, edits));
      }
    }
  });

  it("one long minified line with small changes (word diff)", () => {
    const random = rng(2);
    const minified = REAL_FILES[0].replace(/\s+/g, " ");
    for (let round = 0; round < 6; round += 1) {
      const words = minified.split(" ");
      for (let e = 0; e < 1 + round * 3; e += 1) {
        const at = Math.floor(random() * words.length);
        words[at] = random() < 0.5 ? "x" : `${words[at]}_${e}`;
      }
      expectSameDiff(minified, words.join(" "));
    }
  });

  it("everything changed", () => {
    const file = REAL_FILES[1];
    expectSameDiff(file, file.toUpperCase());
    expectSameDiff(file, file.split("\n").toReversed().join("\n"));
    expectSameDiff(REAL_FILES[0], REAL_FILES[1]);
  });
});

describe("alignSequences equals the table walk on every tie", () => {
  it("all pairs of short sequences over two letters", () => {
    const sequences: string[][] = [[]];
    for (let length = 1; length <= 6; length += 1) {
      for (let bits = 0; bits < 1 << length; bits += 1) {
        sequences.push(Array.from({ length }, (_, i) => ((bits >> i) & 1 ? "a" : "b")));
      }
    }
    let checked = 0;
    for (const a of sequences) {
      for (const b of sequences) {
        const expected = legacyAlign(a, b);
        expect(alignSequences(a, b)).toEqual(expected);
        expect(alignSequences(a, b, 0)).toEqual(expected); // table path
        expect(alignSequences(a, b, Infinity)).toEqual(expected); // Myers path
        checked += 1;
      }
    }
    expect(checked).toBe(127 * 127);
  });

  it("random sequences over small alphabets (many equal-length alignments)", () => {
    const random = rng(3);
    for (let round = 0; round < 3000; round += 1) {
      const alphabet = 2 + Math.floor(random() * 4);
      const gen = () =>
        Array.from({ length: Math.floor(random() * 40) }, () =>
          String.fromCharCode(97 + Math.floor(random() * alphabet)),
        );
      const a = gen();
      const b = random() < 0.5 ? gen() : a.map((c) => (random() < 0.15 ? "z" : c));
      const expected = legacyAlign(a, b);
      expect(alignSequences(a, b, Infinity)).toEqual(expected);
      expect(alignSequences(a, b, 0)).toEqual(expected);
      expect(alignSequences(a, b)).toEqual(expected);
    }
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
