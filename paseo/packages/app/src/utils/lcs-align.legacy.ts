// The previous buildLineDiff, verbatim apart from names and exports: the O(M×N) table walk.
// Test support only (not app code): lcs-align.golden.mjs runs it once to write the expected diffs
// in __fixtures__/lcs-align/golden.json, so the timed test never walks an M×N table.
// Plain TypeScript with type-only imports, so Node runs it directly (type stripping).
import type { DiffLine, DiffSegment } from "./tool-call-parsers";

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

export function legacyBuildLineDiff(originalText: string, updatedText: string): DiffLine[] {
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
