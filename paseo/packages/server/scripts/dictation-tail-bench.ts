/**
 * Offline bench for "dictation clips the last word / weak context" (DT2 dictation-tail).
 *
 * Usage (from packages/server):
 *   npx tsx scripts/dictation-tail-bench.ts [--models-dir ~/.paseo/models/local-speech] [--out /tmp/dt]
 *
 * Uses the real sherpa Parakeet int8 model in-process (no daemon, no worker) and the real
 * DictationStreamManager + SherpaParakeetRealtimeTranscriptionSession, so the stream path is the
 * same code the daemon runs (the worker only forwards append/commit over IPC).
 *
 * Test audio: Kokoro (local TTS) sentences resampled to 16 kHz with ffmpeg, plus the model's own
 * test_wavs/0.wav (real speech).
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import pino from "pino";

import { DictationStreamManager } from "../src/server/dictation/dictation-stream-manager.js";
import type { DictationStreamOutboundMessage } from "../src/server/dictation/dictation-stream-manager.js";
import { parsePcm16MonoWav, pcm16lePeakAbs, pcm16leToFloat32 } from "../src/server/speech/audio.js";
import { SherpaOfflineRecognizerEngine } from "../src/server/speech/providers/local/sherpa/sherpa-offline-recognizer.js";
import { SherpaParakeetRealtimeTranscriptionSession } from "../src/server/speech/providers/local/sherpa/sherpa-parakeet-realtime-session.js";
import { SherpaOnnxTTS } from "../src/server/speech/providers/local/sherpa/sherpa-tts.js";
import type { SpeechToTextProvider } from "../src/server/speech/speech-provider.js";

const RATE = 16000;
const BYTES_PER_MS = (RATE * 2) / 1000;

function arg(name: string, fallback: string): string {
  const i = process.argv.indexOf(name);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1]! : fallback;
}

const modelsDir = arg("--models-dir", path.join(os.homedir(), ".paseo", "models", "local-speech"));
const outDir = arg("--out", path.join(os.tmpdir(), "dictation-tail-bench"));
mkdirSync(outDir, { recursive: true });
const logger = pino({ level: "silent" });

const parakeetDir = path.join(modelsDir, "sherpa-onnx-nemo-parakeet-tdt-0.6b-v2-int8");
const engine = new SherpaOfflineRecognizerEngine(
  {
    model: {
      kind: "nemo_transducer",
      encoder: `${parakeetDir}/encoder.int8.onnx`,
      decoder: `${parakeetDir}/decoder.int8.onnx`,
      joiner: `${parakeetDir}/joiner.int8.onnx`,
      tokens: `${parakeetDir}/tokens.txt`,
    },
    numThreads: 4,
  },
  logger,
);

function decodeWhole(pcm: Buffer): string {
  const peak = pcm16lePeakAbs(pcm) / 32768;
  const gain = peak > 0 && peak < 0.6 ? Math.min(50, 0.6 / peak) : 1;
  const stream = engine.createStream();
  try {
    engine.acceptWaveform(stream, RATE, pcm16leToFloat32(pcm, gain));
    engine.decode(stream);
    const r = engine.getResult(stream);
    return String(typeof r === "object" && r && "text" in r ? r.text : (r ?? "")).trim();
  } finally {
    stream.free?.();
  }
}

/** End of speech: last 10 ms window whose peak exceeds 3% of the clip peak. */
function speechEndBytes(pcm: Buffer): number {
  const peak = pcm16lePeakAbs(pcm);
  const win = 10 * BYTES_PER_MS;
  for (let end = pcm.length; end > win; end -= win) {
    if (pcm16lePeakAbs(pcm.subarray(end - win, end)) > peak * 0.03) return end;
  }
  return pcm.length;
}

const silence = (ms: number) => Buffer.alloc(Math.round(ms * BYTES_PER_MS));

async function synth(tts: SherpaOnnxTTS, text: string, name: string): Promise<Buffer> {
  const wav16 = path.join(outDir, `${name}.wav`);
  if (!existsSync(wav16)) {
    const res = await tts.synthesizeSpeech(text);
    const parts: Buffer[] = [];
    for await (const c of res.stream) parts.push(Buffer.from(c as Buffer));
    const rate = Number(/rate=(\d+)/.exec(res.format)?.[1] ?? 24000);
    const raw = path.join(outDir, `${name}.s16`);
    writeFileSync(raw, Buffer.concat(parts));
    execFileSync("ffmpeg", [
      "-loglevel",
      "error",
      "-y",
      "-f",
      "s16le",
      "-ar",
      String(rate),
      "-ac",
      "1",
      "-i",
      raw,
      "-ar",
      String(RATE),
      "-ac",
      "1",
      "-c:a",
      "pcm_s16le",
      wav16,
    ]);
  }
  return parsePcm16MonoWav(readFileSync(wav16)).pcm16;
}

/** Feed pcm through the real DictationStreamManager (PCM16 format, 100 ms chunks). */
async function decodeViaStream(
  pcm: Buffer,
  autoCommitSeconds: number,
  autoCommitMaxSeconds?: number,
): Promise<string> {
  const stt: SpeechToTextProvider = {
    id: "local",
    createSession: () => new SherpaParakeetRealtimeTranscriptionSession({ engine }),
    transcribeAudio: async () => {
      throw new Error("unused");
    },
  } as unknown as SpeechToTextProvider;
  let resolveFinal!: (t: string) => void;
  let rejectFinal!: (e: Error) => void;
  const final = new Promise<string>((res, rej) => {
    resolveFinal = res;
    rejectFinal = rej;
  });
  const mgr = new DictationStreamManager({
    logger,
    sessionId: "bench",
    stt,
    autoCommitSeconds,
    autoCommitMaxSeconds,
    finalTimeoutMs: 120_000,
    emit: (msg: DictationStreamOutboundMessage) => {
      if (msg.type === "dictation_stream_final") resolveFinal(msg.payload.text);
      if (msg.type === "dictation_stream_error") rejectFinal(new Error(msg.payload.error));
    },
  });
  const format = "audio/pcm;rate=16000;bits=16";
  await mgr.handleStart("d1", format);
  const chunk = 100 * BYTES_PER_MS;
  let seq = 0;
  for (let off = 0; off < pcm.length; off += chunk) {
    await mgr.handleChunk({
      dictationId: "d1",
      seq: seq++,
      audioBase64: pcm.subarray(off, off + chunk).toString("base64"),
      format,
    });
  }
  await mgr.handleFinish("d1", seq - 1);
  return final;
}

const lastWord = (s: string) =>
  (s.trim().split(/\s+/).pop() ?? "").replace(/[^a-z']/gi, "").toLowerCase();

/** Word error rate; with punct, "mode." != "mode" and "Can" != "can" (punctuation + casing). */
function wer(ref: string, hyp: string, punct = false): number {
  const norm = (s: string) =>
    punct
      ? s
          .replace(/30/g, "thirty")
          .replace(/[^A-Za-z'.,?! ]/g, " ")
          .split(/\s+/)
          .filter(Boolean)
      : s
          .toLowerCase()
          .replace(/[^a-z' ]/g, " ")
          .split(/\s+/)
          .filter(Boolean);
  const r = norm(ref);
  const h = norm(hyp);
  const d = Array.from({ length: r.length + 1 }, (_, i) => [i, ...Array(h.length).fill(0)]);
  for (let j = 1; j <= h.length; j++) d[0]![j] = j;
  for (let i = 1; i <= r.length; i++)
    for (let j = 1; j <= h.length; j++)
      d[i]![j] = Math.min(
        d[i - 1]![j]! + 1,
        d[i]![j - 1]! + 1,
        d[i - 1]![j - 1]! + (r[i - 1] === h[j - 1] ? 0 : 1),
      );
  return d[r.length]![h.length]! / Math.max(1, r.length);
}

const SENTENCES = [
  "Please open the settings page and turn on dark mode.",
  "Can you rename the function to parse config.",
  "I think the bug is in the websocket reconnect logic.",
  "Run the tests again and tell me which ones fail.",
  "Add a comment explaining why we retry three times.",
  "Move the button to the left side of the toolbar.",
  "Check whether the cache is cleared on logout.",
  "Then commit the change with a short message.",
  "Send the report to Emmet when you are done.",
  "Make sure the timeout is set to thirty seconds.",
  "After that, update the changelog and bump the version.",
  "Finally, deploy it to staging and let me know how it goes.",
];

async function main() {
  const tts = new SherpaOnnxTTS(
    { preset: "kokoro-en-v0_19", modelDir: path.join(modelsDir, "kokoro-en-v0_19"), numThreads: 4 },
    logger,
  );
  const clips: Array<{ name: string; ref: string; pcm: Buffer }> = [];
  for (const [i, text] of SENTENCES.entries()) {
    clips.push({ name: `s${i}`, ref: text, pcm: await synth(tts, text, `s${i}`) });
  }
  const realWav = path.join(parakeetDir, "test_wavs", "0.wav");
  if (existsSync(realWav)) {
    clips.push({
      name: "real0",
      ref: "",
      pcm: parsePcm16MonoWav(readFileSync(realWav)).pcm16,
    });
  }

  // E1: tail handling. Cut at speech end ("released exactly on the last word"), minus N ms
  // (emulating audio lost on stop), with and without trailing silence padding.
  const cuts = [0, 100, 200, 300];
  const pads = [0, 250, 500];
  const e1: Record<string, { ok: number; n: number }> = {};
  const e1Rows: string[] = [];
  for (const clip of clips) {
    const ref = clip.ref || decodeWhole(clip.pcm);
    const want = lastWord(ref);
    const end = speechEndBytes(clip.pcm);
    for (const cut of cuts) {
      for (const pad of pads) {
        const cutBytes = Math.max(0, end - Math.round(cut * BYTES_PER_MS)) & ~1;
        const pcm = Buffer.concat([clip.pcm.subarray(0, cutBytes), silence(pad)]);
        const text = decodeWhole(pcm);
        const ok = lastWord(text) === want;
        const key = `cut-${cut}ms pad-${pad}ms`;
        e1[key] ??= { ok: 0, n: 0 };
        e1[key].n += 1;
        if (ok) e1[key].ok += 1;
        e1Rows.push(`${clip.name}\t${key}\t${ok ? "OK " : "MISS"}\t${text}`);
      }
    }
  }
  console.log("## E1 last word kept (whole decode), by condition");
  for (const [k, v] of Object.entries(e1)) console.log(`${k}\t${v.ok}/${v.n}`);
  writeFileSync(path.join(outDir, "e1-rows.tsv"), e1Rows.join("\n") + "\n");

  // E2: stream path == whole decode? (same audio: tight cut, no pad)
  console.log("\n## E2 stream path vs whole decode (tight cut, no pad)");
  let same = 0;
  for (const clip of clips) {
    const pcm = clip.pcm.subarray(0, speechEndBytes(clip.pcm));
    const whole = decodeWhole(pcm);
    const streamed = await decodeViaStream(pcm, 15);
    if (whole === streamed) same += 1;
    else console.log(`DIFF ${clip.name}\n  whole:  ${whole}\n  stream: ${streamed}`);
  }
  console.log(`identical: ${same}/${clips.length}`);

  // E3: long dictation (>30 s) across the auto-commit cut. "hard" = legacy (cut exactly at the
  // limit), "pause" = cut at the first pause past the limit (fix/dictation-tail).
  const gap = silence(250);
  const longPcm = Buffer.concat(
    clips.filter((c) => c.ref).flatMap((c) => [c.pcm.subarray(0, speechEndBytes(c.pcm)), gap]),
  );
  const longRef = SENTENCES.join(" ");
  console.log(`\n## E3 long dictation (${(longPcm.length / BYTES_PER_MS / 1000).toFixed(1)} s)`);
  const runs: Array<[string, () => Promise<string>]> = [
    ["whole decode", async () => decodeWhole(longPcm)],
  ];
  for (const soft of [4, 7, 10, 15]) {
    runs.push([`hard cut every ${soft}s`, () => decodeViaStream(longPcm, soft, soft)]);
    runs.push([`pause cut past ${soft}s`, () => decodeViaStream(longPcm, soft)]);
  }
  for (const [label, run] of runs) {
    const text = await run();
    console.log(
      `${label}: WER ${(wer(longRef, text) * 100).toFixed(1)}%  punct+case WER ${(wer(longRef, text, true) * 100).toFixed(1)}%\n  ${text}`,
    );
  }
  tts.free();
  engine.free();
}

void main().catch((err) => {
  console.error(err);
  process.exit(1);
});
