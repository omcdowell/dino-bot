import { describe, expect, it } from "vitest";

import {
  findForcedCutWindow,
  joinOverlappingBlocks,
  resolveDictationBlockPolicy,
  wordsFromSherpaResult,
  wordsToText,
  type TimedWord,
} from "./dictation-blocks.js";

/** Words "a0 a1 ..." of 0.3 s each, `gap` apart, from t0, times shifted by `shift`. */
function words(t0: number, n: number, gap: number, shift = 0, from = 0): TimedWord[] {
  return Array.from({ length: n }, (_, i) => {
    const start = t0 + i * (0.3 + gap) + shift;
    return { text: ` a${from + i}`, start, end: start + 0.3 };
  });
}

function texts(ws: TimedWord[]): string[] {
  return ws.map((w) => w.text.trim());
}

describe("wordsFromSherpaResult", () => {
  it("groups BPE tokens into words with absolute times and keeps punctuation", () => {
    const result = {
      text: "Well, I don't wish.",
      tokens: [" Well", ",", " I", " don", "'", "t", " w", "ish", "."],
      timestamps: [0.4, 0.64, 0.72, 0.88, 0.96, 1.04, 1.12, 1.2, 1.36],
      durations: [0.24, 0.08, 0.16, 0.08, 0.08, 0.08, 0.08, 0.16, 0.08],
    };
    const ws = wordsFromSherpaResult(result, 100);
    expect(texts(ws!)).toEqual(["Well,", "I", "don't", "wish."]);
    expect(ws![0]!.start).toBeCloseTo(100.4);
    expect(ws![3]!.end).toBeCloseTo(101.44);
    expect(wordsToText(ws!)).toBe(result.text);
  });

  it("returns null without token timestamps", () => {
    expect(wordsFromSherpaResult({ text: "hi" }, 0)).toBeNull();
    expect(wordsFromSherpaResult("hi", 0)).toBeNull();
  });
});

describe("joinOverlappingBlocks", () => {
  // left block covers [0, 100], right block [95, ...]; overlap [95, 100]
  const all = words(90, 40, 0.15); // a0 at 90.0 ... words every 0.45 s
  const left = all
    .filter((w) => w.start < 99.8)
    .map((w) => ({ text: w.text, start: w.start, end: w.end }));
  const expected = texts(all);

  for (const shift of [-0.06, -0.03, 0, 0.03, 0.06]) {
    it(`keeps every boundary word exactly once (right block timing off by ${shift}s)`, () => {
      const right = all
        .filter((w) => w.end > 95.2)
        .map((w) => ({
          text: w.text,
          start: w.start + shift,
          end: w.end + shift,
        }));
      const joined = joinOverlappingBlocks(left, right, 95, 100);
      expect([...texts(joined.left), ...texts(joined.right)]).toEqual(expected);
      expect(joined.split).toBeGreaterThan(95.9);
      expect(joined.split).toBeLessThan(99.1);
    });
  }

  for (const shift of [-0.08, -0.04, 0.04, 0.08]) {
    it(`no gap between words: still every word once (shift ${shift}s)`, () => {
      const tight = words(90, 40, 0);
      const l = tight.filter((w) => w.start < 99.9);
      const r = tight
        .filter((w) => w.end > 95.1)
        .map((w) => ({ text: w.text, start: w.start + shift, end: w.end + shift }));
      const joined = joinOverlappingBlocks(l, r, 95, 100);
      expect([...texts(joined.left), ...texts(joined.right)]).toEqual(texts(tight));
    });
  }

  it("ignores garbled words at both blocks' cut edges", () => {
    const l = [...words(90, 22, 0.15), { text: " garbledL", start: 99.9, end: 100 }];
    const r = [{ text: " garbledR", start: 95, end: 95.1 }, ...words(95.4, 20, 0.15, 0, 12)];
    const joined = joinOverlappingBlocks(l, r, 95, 100);
    const out = [...texts(joined.left), ...texts(joined.right)];
    expect(out).not.toContain("garbledL");
    expect(out).not.toContain("garbledR");
  });
});

describe("findForcedCutWindow", () => {
  it("cuts in the middle of the longest quiet run at or after the search start", () => {
    const peaks = Array.from({ length: 100 }, () => 5000);
    for (let w = 10; w < 40; w++) peaks[w] = 0; // longest, but before the search window
    for (let w = 60; w < 64; w++) peaks[w] = 0;
    for (let w = 80; w < 90; w++) peaks[w] = 0;
    expect(findForcedCutWindow(peaks, 50, 300)).toBe(85);
  });

  it("without any quiet window, cuts at the quietest one", () => {
    const peaks = Array.from({ length: 100 }, (_, i) => (i === 70 ? 900 : 5000));
    expect(findForcedCutWindow(peaks, 50, 300)).toBe(70);
  });
});

describe("resolveDictationBlockPolicy", () => {
  it("caps blocks at 180 s on GPU and 120 s on CPU, commits at >= 0.6 s pauses after 60 s", () => {
    const gpu = resolveDictationBlockPolicy({ provider: "cuda", env: {} });
    const cpu = resolveDictationBlockPolicy({ provider: "cpu", env: {} });
    expect(gpu).toMatchObject({ maxBlockSeconds: 180, minBlockSeconds: 60, pauseMs: 600 });
    expect(cpu).toMatchObject({ maxBlockSeconds: 120, minBlockSeconds: 60, pauseMs: 600 });
    expect(gpu.overlapSeconds).toBe(5);
    expect(gpu.forcedCutSearchSeconds).toBe(30);
  });

  it("env can tune the block but never past what the GPU or the model can take", () => {
    const env = {
      PASEO_DICTATION_BLOCK_MAX_SECONDS: "999",
      PASEO_DICTATION_BLOCK_MIN_SECONDS: "90",
    };
    expect(resolveDictationBlockPolicy({ provider: "cuda", env }).maxBlockSeconds).toBe(180);
    expect(
      resolveDictationBlockPolicy({ provider: "cuda", env, maxCudaAudioSeconds: 150 })
        .maxBlockSeconds,
    ).toBe(150);
    expect(resolveDictationBlockPolicy({ provider: "cpu", env }).maxBlockSeconds).toBe(300);
    expect(resolveDictationBlockPolicy({ provider: "cpu", env }).minBlockSeconds).toBe(90);
  });
});
