import { describe, expect, it } from "vitest";

import { SherpaParakeetRealtimeTranscriptionSession } from "./sherpa-parakeet-realtime-session.js";

const RATE = 16000;
const AMP = 8000;
const TS_STEP = 0.08; // Parakeet reports token times on an 80 ms grid

/**
 * Fake Parakeet: a "word" is a burst of constant non-zero samples whose length encodes the
 * word (200 ms + 10 ms per id). A burst clipped by a block edge has the wrong length and comes
 * out garbled ("x<ms>"), just like a real word cut in half. Times are rounded to the 80 ms grid.
 */
class FakeEngine {
  readonly sampleRate = RATE;
  readonly decodedSeconds: number[] = [];
  constructor(readonly provider: "cpu" | "cuda") {}

  createStream() {
    const stream = {
      samples: new Float32Array(0),
      acceptWaveform(arg: { samples: Float32Array; sampleRate: number }) {
        stream.samples = arg.samples;
      },
      free() {},
    };
    return stream;
  }

  acceptWaveform(
    stream: { acceptWaveform: (a: { samples: Float32Array; sampleRate: number }) => void },
    sampleRate: number,
    samples: Float32Array,
  ) {
    stream.acceptWaveform({ samples, sampleRate });
  }

  decode(stream: { samples: Float32Array }) {
    this.decodedSeconds.push(stream.samples.length / RATE);
  }

  getResult(stream: { samples: Float32Array }) {
    const s = stream.samples;
    const tokens: string[] = [];
    const timestamps: number[] = [];
    const durations: number[] = [];
    let start = -1;
    for (let i = 0; i <= s.length; i++) {
      const on = i < s.length && Math.abs(s[i]!) > 1e-3;
      if (on && start < 0) start = i;
      if (!on && start >= 0) {
        const ms = Math.round(((i - start) / RATE) * 1000);
        const id = (ms - 200) / 10;
        const word =
          Number.isInteger(id) && id >= 0 && start > 0 && i < s.length ? `w${id}` : `x${ms}`;
        tokens.push(` ${word}`);
        timestamps.push(Math.round(start / RATE / TS_STEP) * TS_STEP);
        durations.push(Math.max(TS_STEP, Math.round((i - start) / RATE / TS_STEP) * TS_STEP));
        start = -1;
      }
    }
    return { text: tokens.join("").trim(), tokens, timestamps, durations };
  }
}

/** Speech: word ids with the gap (ms) after each. */
function speech(words: Array<[id: number, gapMs: number]>): { pcm: Buffer; text: string } {
  const parts: Buffer[] = [Buffer.alloc(Math.round(0.3 * RATE) * 2)];
  for (const [id, gap] of words) {
    const burst = Buffer.alloc(Math.round(((200 + id * 10) / 1000) * RATE) * 2);
    for (let o = 0; o < burst.length; o += 2) burst.writeInt16LE(AMP, o);
    parts.push(burst, Buffer.alloc(Math.round((gap / 1000) * RATE) * 2));
  }
  return { pcm: Buffer.concat(parts), text: words.map(([id]) => `w${id}`).join(" ") };
}

/** n words with a fixed gap; ids cycle so neighbours differ. */
function talk(n: number, gapMs: number, from = 0): Array<[number, number]> {
  return Array.from({ length: n }, (_, i) => [(from + i) % 30, gapMs] as [number, number]);
}

function secondsOf(words: Array<[number, number]>): number {
  return words.reduce((s, [id, gap]) => s + (200 + id * 10 + gap) / 1000, 0);
}

interface Run {
  session: SherpaParakeetRealtimeTranscriptionSession;
  engine: FakeEngine;
  committed: Array<{ segmentId: string; auto?: boolean }>;
  finals: Map<string, string>;
  finalOrder: string[];
  partials: string[];
}

async function feed(
  pcm: Buffer,
  opts: {
    provider?: "cpu" | "cuda";
    previewEveryMs?: number;
    env?: NodeJS.ProcessEnv;
    /** Called once at this second of audio (before the chunk is appended). */
    at?: { seconds: number; fn: (run: Run) => void };
  } = {},
): Promise<Run> {
  const engine = new FakeEngine(opts.provider ?? "cpu");
  const session = new SherpaParakeetRealtimeTranscriptionSession({
    engine: engine as never,
    minDecodeIntervalMs: opts.previewEveryMs ?? 1e9,
    env: opts.env ?? {},
  });
  const run: Run = {
    session,
    engine,
    committed: [],
    finals: new Map(),
    finalOrder: [],
    partials: [],
  };
  session.on("committed", (p: { segmentId: string; auto?: boolean }) => run.committed.push(p));
  session.on("transcript", (p: { segmentId: string; transcript: string; isFinal: boolean }) => {
    if (p.isFinal) {
      run.finals.set(p.segmentId, p.transcript);
      run.finalOrder.push(p.segmentId);
    } else run.partials.push(p.transcript);
  });
  session.on("error", (e: unknown) => {
    throw e;
  });
  await session.connect();
  const chunk = (RATE / 10) * 2; // 100 ms, like the app
  let fired = false;
  for (let off = 0, n = 0; off < pcm.length; off += chunk, n++) {
    if (opts.at && !fired && off / 2 / RATE >= opts.at.seconds) {
      fired = true;
      opts.at.fn(run);
    }
    session.appendPcm16(pcm.subarray(off, off + chunk));
    // real time: the event loop turns between chunks, so committed blocks decode meanwhile
    if (n % 10 === 0) await new Promise((r) => setTimeout(r, 0));
  }
  return run;
}

async function finish(run: Run): Promise<string> {
  run.session.commit();
  await run.session.whenIdle();
  return run.committed
    .map((c) => run.finals.get(c.segmentId))
    .join(" ")
    .replace(/\s+/g, " ")
    .trim();
}

function blockDecodes(run: Run): number[] {
  return run.engine.decodedSeconds;
}

describe("SherpaParakeetRealtimeTranscriptionSession blocks", () => {
  it("does not cut at a 0.6 s pause before the block is 60 s long", async () => {
    const words = [...talk(50, 200), [5, 800] as [number, number], ...talk(50, 200, 7)];
    expect(secondsOf(words)).toBeLessThan(60);
    const { pcm, text } = speech(words);
    const run = await feed(pcm);
    expect(await finish(run)).toBe(text);
    expect(run.committed.filter((c) => c.auto)).toHaveLength(0);
    expect(blockDecodes(run)).toHaveLength(1);
  });

  it("pause cut: commits at the first >= 0.6 s pause once the block is >= 60 s, no overlap", async () => {
    const first = talk(150, 200);
    const firstSec = secondsOf(first) + 0.3;
    expect(firstSec).toBeGreaterThan(60);
    const words = [...first.slice(0, -1), [first[first.length - 1]![0], 700] as [number, number]];
    words.push(...talk(40, 200, 3));
    const { pcm, text } = speech(words);
    const run = await feed(pcm);
    expect(run.committed.filter((c) => c.auto)).toHaveLength(1);
    const final = await finish(run);
    expect(final).toBe(text);
    const [a, b] = blockDecodes(run);
    // first block ends 0.6-0.7 s into the 0.7 s pause (100 ms chunks); the second starts right
    // there (no overlap)
    expect(a).toBeGreaterThanOrEqual(firstSec - 0.2 + 0.6);
    expect(a).toBeLessThanOrEqual(firstSec - 0.2 + 0.7);
    expect(a! + b!).toBeCloseTo(pcm.length / 2 / RATE, 1);
  });

  it("forced cut: at the cap, cuts at the longest gap in the last 30 s, never at the cap itself", async () => {
    // continuous speech (no 0.6 s pause) for > 180 s, one 450 ms gap at ~165 s
    const words = talk(560, 250);
    let t = 0.3;
    let gapStart = -1;
    for (const word of words) {
      t += (200 + word[0] * 10) / 1000;
      if (gapStart < 0 && t > 165) {
        word[1] = 450;
        gapStart = t;
      }
      t += word[1] / 1000;
    }
    expect(secondsOf(words)).toBeGreaterThan(200);
    const { pcm, text } = speech(words);
    const run = await feed(pcm, { provider: "cuda" });
    const final = await finish(run);
    expect(run.committed.filter((c) => c.auto)).toHaveLength(1);
    const [a, b] = blockDecodes(run);
    expect(a).toBeCloseTo(gapStart + 0.225, 1);
    // the next block starts 5 s before the cut
    expect(a! + b! - pcm.length / 2 / RATE).toBeCloseTo(5, 1);
    expect(final).toBe(text);
  });

  it("overlap join: every word exactly once across a forced cut in tight speech", async () => {
    for (const gap of [40, 90, 130]) {
      const words = talk(700, gap);
      const { pcm, text } = speech(words);
      const run = await feed(pcm, { provider: "cpu" });
      const final = await finish(run);
      expect(run.committed.filter((c) => c.auto).length).toBeGreaterThanOrEqual(1);
      expect(final).not.toMatch(/x\d+/);
      expect(final).toBe(text);
    }
  });

  it("caps blocks per provider: 180 s on GPU, 120 s on CPU", async () => {
    const { pcm, text } = speech(talk(1400, 250)); // ~11 min, no long pause
    for (const [provider, cap] of [
      ["cuda", 180],
      ["cpu", 120],
    ] as const) {
      const run = await feed(pcm, { provider });
      expect(await finish(run)).toBe(text);
      const blocks = blockDecodes(run);
      expect(Math.max(...blocks)).toBeLessThanOrEqual(cap);
      expect(Math.max(...blocks)).toBeGreaterThan(cap - 30);
      expect(run.session.policy.maxBlockSeconds).toBe(cap);
    }
    const env = { PASEO_DICTATION_BLOCK_MAX_SECONDS: "400" };
    const run = await feed(Buffer.alloc(0), { provider: "cuda", env });
    expect(run.session.policy.maxBlockSeconds).toBe(180);
  });

  it("decodes finished blocks while the user is still talking; stop waits for the last only", async () => {
    const first = talk(150, 200);
    first[first.length - 1]![1] = 800;
    const { pcm } = speech([...first, ...talk(60, 200, 4)]);
    let decodedBeforeStop = 0;
    const run = await feed(pcm, {
      at: { seconds: secondsOf(first) + 10, fn: (r) => (decodedBeforeStop = r.finals.size) },
    });
    expect(decodedBeforeStop).toBe(1);
    const before = run.engine.decodedSeconds.length;
    await finish(run);
    expect(run.engine.decodedSeconds.length - before).toBe(1);
  });

  it("live preview decodes only a trailing window, and keeps the earlier words", async () => {
    const { pcm } = speech(talk(150, 200));
    const run = await feed(pcm, { previewEveryMs: 0 });
    const previews = blockDecodes(run);
    expect(previews.length).toBeGreaterThan(10);
    expect(Math.max(...previews)).toBeLessThanOrEqual(15);
    const last = run.partials[run.partials.length - 1]!;
    expect(last.startsWith("w0 w1 w2")).toBe(true);
    expect(last.split(" ").length).toBeGreaterThan(100);
  });

  it("silent blocks are dropped without a decode", async () => {
    const run = await feed(Buffer.alloc(70 * RATE * 2));
    expect(await finish(run)).toBe("");
    expect(blockDecodes(run)).toHaveLength(0);
  });
});
