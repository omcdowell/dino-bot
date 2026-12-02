/**
 * Offline bench for DT4 dictation blocks (big blocks at long pauses, capped, overlap join at
 * forced cuts, background block decoding).
 *
 * Usage (from packages/server):
 *   npx tsx scripts/dictation-blocks-bench.ts build-stretch [--out /tmp/dictation-blocks]
 *   npx tsx scripts/dictation-blocks-bench.ts run [--audio-dir /tmp/dictation-oneblock/audio]
 *       [--names tts-2m,tts-10m,tts-20m,stretch] [--only cuda|cpu]
 *   npx tsx scripts/dictation-blocks-bench.ts job --audio X.wav --provider cuda|cpu
 *
 * build-stretch: from DT3's Kokoro sentence clips (dictation-oneblock-bench.ts build), a file
 *   with ~40 s of normal dictation, then > 180 s where no pause reaches 0.6 s (0.12-0.45 s
 *   between sentences), then ~40 s normal again. Same -55 dBFS noise floor as DT3.
 *
 * job: the real DictationStreamManager + SherpaParakeetRealtimeTranscriptionSession (blocks),
 *   audio fed as fast as possible, live preview off. Before stop it waits until every block
 *   committed so far is decoded (in real time the user is still talking meanwhile), then
 *   measures stop -> dictation_stream_final. It also replays the measured block decode times
 *   on the real-time clock (a block decodes once it is sealed and the previous decode ended)
 *   to get the wait at stop for live speech.
 *
 * run: one child per (audio, provider) in a systemd --user scope (MemoryMax=5G), peak VRAM by
 *   nvidia-smi over pids new since the job started (as DT3). Scores WER and boundary word
 *   errors: alignment errors within 3 words of a block join whose reference word the model
 *   does not also get wrong away from joins.
 */
import { spawn } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pino from "pino";

import {
  cudaLibraryPath,
  findSilences,
  gpuApps,
  rng,
  SENTENCES,
  wav,
  wer,
} from "./dictation-oneblock-bench.js";

const RATE = 16000;
const BYTES_PER_MS = (RATE * 2) / 1000;

function arg(name: string, fallback: string): string {
  const i = process.argv.indexOf(name);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1]! : fallback;
}

const modelsDir = arg("--models-dir", path.join(os.homedir(), ".paseo", "models", "local-speech"));
const outDir = arg("--out", path.join(os.tmpdir(), "dictation-blocks"));
const dt3AudioDir = arg("--audio-dir", path.join(os.tmpdir(), "dictation-oneblock", "audio"));
const logger = pino({ level: "silent" });

// ---------------------------------------------------------------- build-stretch

async function buildStretch(): Promise<void> {
  const { parsePcm16MonoWav } = await import("../src/server/speech/audio.js");
  const clips = SENTENCES.map((_, i) => {
    const pcm = parsePcm16MonoWav(readFileSync(path.join(dt3AudioDir, "tts", `s${i}.wav`))).pcm16;
    const sil = findSilences(pcm, 10);
    const lead = sil[0] && sil[0][0] === 0 ? sil[0][1] : 0;
    const last = sil[sil.length - 1];
    const tail = last && last[1] >= pcm.length - 20 * BYTES_PER_MS ? last[0] : pcm.length;
    return pcm.subarray(
      Math.max(0, lead - 40 * BYTES_PER_MS) & ~1,
      Math.min(pcm.length, tail + 60 * BYTES_PER_MS) & ~1,
    );
  });
  const r = rng(7);
  const parts: Buffer[] = [];
  const refs: string[] = [];
  let bytes = 0;
  let order: number[] = [];
  const pause = (ms: number) => Buffer.alloc(Math.round(ms * BYTES_PER_MS) & ~1);
  const push = (b: Buffer) => {
    parts.push(b);
    bytes += b.length;
  };
  const sentence = () => {
    if (!order.length) {
      order = SENTENCES.map((_, i) => i);
      for (let i = order.length - 1; i > 0; i--) {
        const j = Math.floor(r() * (i + 1));
        [order[i], order[j]] = [order[j]!, order[i]!];
      }
    }
    const i = order.shift()!;
    push(clips[i]!);
    refs.push(SENTENCES[i]!);
  };
  const sec = () => bytes / BYTES_PER_MS / 1000;
  push(pause(500));
  let inPara = 0;
  const normal = (until: number) => {
    while (sec() < until) {
      sentence();
      inPara += 1;
      if (inPara >= 4) {
        inPara = 0;
        push(pause(1000 + r() * 1500));
      } else push(pause(250 + r() * 450));
    }
  };
  normal(40);
  push(pause(1500));
  const stretchStart = sec();
  while (sec() - stretchStart < 215) {
    sentence();
    push(pause(80 + r() * 220));
  }
  const stretchEnd = sec();
  push(pause(1500));
  normal(stretchEnd + 40);
  push(pause(400));
  const all = Buffer.concat(parts);
  for (let o = 0; o < all.length; o += 2) {
    const g = Math.sqrt(-2 * Math.log(r() || 1e-9)) * Math.cos(2 * Math.PI * r());
    all.writeInt16LE(Math.max(-32768, Math.min(32767, all.readInt16LE(o) + Math.round(g * 55))), o);
  }
  mkdirSync(path.join(outDir, "audio"), { recursive: true });
  writeFileSync(path.join(outDir, "audio", "stretch.wav"), wav(all));
  writeFileSync(path.join(outDir, "audio", "stretch.txt"), refs.join(" ") + "\n");
  // the stretch must have no >= 0.6 s pause (measured on the noisy audio)
  const s0 = Math.round(stretchStart * 1000 * BYTES_PER_MS);
  const s1 = Math.round(stretchEnd * 1000 * BYTES_PER_MS);
  const inside = findSilences(all, 600).filter(([a, b]) => b > s0 + 100 * BYTES_PER_MS && a < s1);
  console.log(
    `stretch.wav: ${sec().toFixed(1)} s, ${refs.length} sentences, no-pause stretch ` +
      `${stretchStart.toFixed(1)}-${stretchEnd.toFixed(1)} s (${(stretchEnd - stretchStart).toFixed(1)} s), ` +
      `>=0.6 s silences inside: ${inside.length}`,
  );
}

// ---------------------------------------------------------------- job (child)

async function job(): Promise<void> {
  const { SherpaOfflineRecognizerEngine } =
    await import("../src/server/speech/providers/local/sherpa/sherpa-offline-recognizer.js");
  const { SherpaParakeetRealtimeTranscriptionSession } =
    await import("../src/server/speech/providers/local/sherpa/sherpa-parakeet-realtime-session.js");
  const { DictationStreamManager } =
    await import("../src/server/dictation/dictation-stream-manager.js");
  const { parsePcm16MonoWav } = await import("../src/server/speech/audio.js");
  const provider = arg("--provider", "cpu") as "cpu" | "cuda";
  const threads = Number(arg("--threads", "2"));
  const pcm = parsePcm16MonoWav(readFileSync(arg("--audio", ""))).pcm16;
  const audioSec = pcm.length / BYTES_PER_MS / 1000;
  const dir = path.join(
    modelsDir,
    provider === "cuda"
      ? "sherpa-onnx-nemo-parakeet-tdt-0.6b-v2-fp32"
      : "sherpa-onnx-nemo-parakeet-tdt-0.6b-v2-int8",
  );
  const sfx = provider === "cuda" ? "" : ".int8";
  const engine = new SherpaOfflineRecognizerEngine(
    {
      model: {
        kind: "nemo_transducer",
        encoder: `${dir}/encoder${sfx}.onnx`,
        decoder: `${dir}/decoder${sfx}.onnx`,
        joiner: `${dir}/joiner${sfx}.onnx`,
        tokens: `${dir}/tokens.txt`,
      },
      numThreads: threads,
      provider,
    },
    logger,
  );
  // instrument decodes: audio length and wall time of each
  const decodes: Array<{ sec: number; ms: number }> = [];
  const accepted = new WeakMap<object, number>();
  const acceptWaveform = engine.acceptWaveform.bind(engine);
  engine.acceptWaveform = (s, rate, samples) => {
    accepted.set(s, (accepted.get(s) ?? 0) + samples.length / rate);
    acceptWaveform(s, rate, samples);
  };
  const decode = engine.decode.bind(engine);
  let previewDecodes = 0;
  engine.decode = (s) => {
    // block decodes only (the session runs one live preview right at the start)
    const isPreview = new Error().stack?.includes("runPreview") ?? false;
    const t = performance.now();
    decode(s);
    if (isPreview) previewDecodes += 1;
    else decodes.push({ sec: accepted.get(s) ?? 0, ms: performance.now() - t });
  };
  // warm-up (CUDA init), then a preview-sized decode to report the live preview cost
  type Session = InstanceType<typeof SherpaParakeetRealtimeTranscriptionSession>;
  const decodeOnce = (p: Buffer) => {
    const s = engine.createStream();
    const f = new Float32Array(p.length / 2);
    for (let i = 0; i < f.length; i++) f[i] = p.readInt16LE(i * 2) / 32768;
    engine.acceptWaveform(s, RATE, f);
    engine.decode(s);
    s.free?.();
  };
  decodeOnce(pcm.subarray(0, 5 * RATE * 2));
  decodeOnce(pcm.subarray(0, 15 * RATE * 2));
  const previewMs = decodes[decodes.length - 1]!.ms;
  decodes.length = 0;

  let session!: Session;
  const sealedAt: number[] = [];
  const blockTexts = new Map<string, string>();
  const blockOrder: string[] = [];
  let fedSec = 0;
  const stt = {
    id: "local",
    createSession: () => {
      session = new SherpaParakeetRealtimeTranscriptionSession({
        engine,
        minDecodeIntervalMs: 1e9, // live preview off: its cost is reported separately
      });
      session.on("committed", ({ segmentId }: { segmentId: string }) => {
        blockOrder.push(segmentId);
        sealedAt.push(fedSec);
      });
      session.on(
        "transcript",
        (e: { segmentId: string; transcript: string; isFinal: boolean }) =>
          e.isFinal && blockTexts.set(e.segmentId, e.transcript),
      );
      return session;
    },
  };
  let resolveFinal!: (t: string) => void;
  let rejectFinal!: (e: Error) => void;
  const final = new Promise<string>((res, rej) => {
    resolveFinal = res;
    rejectFinal = rej;
  });
  const mgr = new DictationStreamManager({
    logger,
    sessionId: "bench",
    stt: stt as never,
    finalTimeoutMs: 600_000,
    emit: (msg) => {
      if (msg.type === "dictation_stream_final") resolveFinal(msg.payload.text);
      if (msg.type === "dictation_stream_error") rejectFinal(new Error(msg.payload.error));
    },
  });
  const format = "audio/pcm;rate=16000;bits=16";
  await mgr.handleStart("d1", format);
  const chunk = 100 * BYTES_PER_MS;
  let seq = 0;
  for (let off = 0; off < pcm.length; off += chunk) {
    const part = pcm.subarray(off, off + chunk);
    fedSec += part.length / BYTES_PER_MS / 1000;
    await mgr.handleChunk({
      dictationId: "d1",
      seq: seq++,
      audioBase64: part.toString("base64"),
      format,
    });
    if (seq % 50 === 0) await new Promise((r) => setTimeout(r, 0));
  }
  await session.whenIdle(); // live: earlier blocks finished decoding while the user talked
  const t = performance.now();
  await mgr.handleFinish("d1", seq - 1);
  const text = await final;
  const stopMs = performance.now() - t;
  // replay on the real-time clock
  let clock = 0;
  for (let i = 0; i < decodes.length; i++) {
    clock = Math.max(sealedAt[i] ?? audioSec, clock) + decodes[i]!.ms / 1000;
  }
  const simWaitMs = Math.max(0, clock - audioSec) * 1000;
  const blocks = blockOrder.map((id, i) => ({
    sec: +(decodes[i]?.sec ?? 0).toFixed(1),
    ms: Math.round(decodes[i]?.ms ?? 0),
    sealedAt: +(sealedAt[i] ?? 0).toFixed(1),
    words: normWords(blockTexts.get(id) ?? "").length,
  }));
  const out = {
    text,
    stopMs,
    simWaitMs,
    previewMs,
    previewDecodes,
    blocks,
    maxRssMB: Math.round(process.resourceUsage().maxRSS / 1024),
  };
  process.stdout.write(`\nBENCH_RESULT ${JSON.stringify(out)}\n`);
  session.close();
  engine.free();
}

// ---------------------------------------------------------------- scoring

function normWords(s: string): string[] {
  const NUM: Record<string, string> = {
    "3": "three",
    "6": "six",
    "7": "seven",
    "10": "ten",
    "15": "fifteen",
    "30": "thirty",
  };
  return s
    .replace(/\b(3|6|7|10|15|30)\b/g, (d) => NUM[d]!)
    .toLowerCase()
    .replace(/[^a-z' ]/g, " ")
    .split(/\s+/)
    .filter(Boolean);
}

/** Alignment: per hyp position, whether it is an error, and per ref word whether it was hit. */
function align(ref: string[], hyp: string[]) {
  const n = ref.length;
  const m = hyp.length;
  const d = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
  for (let i = 0; i <= n; i++) d[i]![0] = i;
  for (let j = 0; j <= m; j++) d[0]![j] = j;
  for (let i = 1; i <= n; i++)
    for (let j = 1; j <= m; j++)
      d[i]![j] = Math.min(
        d[i - 1]![j]! + 1,
        d[i]![j - 1]! + 1,
        d[i - 1]![j - 1]! + (ref[i - 1] === hyp[j - 1] ? 0 : 1),
      );
  // error events: {hypPos (position between hyp words), refIndex | -1}
  const events: Array<{ hypPos: number; ref: number; kind: string; text: string }> = [];
  let i = n;
  let j = m;
  while (i > 0 || j > 0) {
    if (i > 0 && j > 0 && d[i]![j] === d[i - 1]![j - 1]! + (ref[i - 1] === hyp[j - 1] ? 0 : 1)) {
      if (ref[i - 1] !== hyp[j - 1])
        events.push({
          hypPos: j - 1,
          ref: i - 1,
          kind: "sub",
          text: `${ref[i - 1]}->${hyp[j - 1]}`,
        });
      i--;
      j--;
    } else if (i > 0 && d[i]![j] === d[i - 1]![j]! + 1) {
      events.push({ hypPos: j, ref: i - 1, kind: "del", text: `-${ref[i - 1]}` });
      i--;
    } else {
      events.push({ hypPos: j - 1, ref: -1, kind: "ins", text: `+${hyp[j - 1]}` });
      j--;
    }
  }
  return events.toReversed();
}

function boundaryErrors(ref: string, hyp: string, blockWordCounts: number[]) {
  const r = normWords(ref);
  const h = normWords(hyp);
  // hyp word index where each block join falls (block texts normalized the same way)
  const joins: number[] = [];
  let acc = 0;
  for (const c of blockWordCounts.slice(0, -1)) {
    acc += c;
    joins.push(acc);
  }
  const events = align(r, h);
  const near = (e: { hypPos: number }) => joins.some((j) => Math.abs(e.hypPos - j) <= 3);
  // model errors: reference words the model also gets wrong away from joins
  const missCount = new Map<string, number>();
  const seen = new Map<string, number>();
  for (const w of r) seen.set(w, (seen.get(w) ?? 0) + 1);
  for (const e of events)
    if (e.ref >= 0 && !near(e)) missCount.set(r[e.ref]!, (missCount.get(r[e.ref]!) ?? 0) + 1);
  const atJoins = events.filter(near);
  const boundary = atJoins.filter((e) => {
    if (e.ref < 0) return true;
    const w = r[e.ref]!;
    return (missCount.get(w) ?? 0) / (seen.get(w) ?? 1) < 0.5;
  });
  return {
    joins: joins.length,
    atJoins: atJoins.map((e) => e.text),
    boundary: boundary.map((e) => e.text),
  };
}

// ---------------------------------------------------------------- run (orchestrator)

async function runJob(audio: string, provider: string, threads: number) {
  const platformDir = path.dirname(
    createRequire(import.meta.url).resolve("sherpa-onnx-linux-x64/package.json"),
  );
  const ld = [
    provider === "cuda" ? cudaLibraryPath() : "",
    platformDir,
    process.env.LD_LIBRARY_PATH,
  ]
    .filter(Boolean)
    .join(":");
  const baseline = new Set(gpuApps().keys());
  const child = spawn(
    "systemd-run",
    [
      "--user",
      "--scope",
      "-q",
      "-p",
      "MemoryMax=5G",
      "-p",
      "MemorySwapMax=0",
      process.execPath,
      "--import",
      "tsx",
      fileURLToPath(import.meta.url),
      "job",
      "--audio",
      audio,
      "--provider",
      provider,
      "--threads",
      String(threads),
      "--models-dir",
      modelsDir,
    ],
    { env: { ...process.env, LD_LIBRARY_PATH: ld }, stdio: ["ignore", "pipe", "pipe"] },
  );
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (d) => (stdout += d));
  child.stderr.on("data", (d) => (stderr += d));
  let peakVram = 0;
  const poll = setInterval(() => {
    let sum = 0;
    for (const [pid, mb] of gpuApps()) if (!baseline.has(pid)) sum += mb;
    peakVram = Math.max(peakVram, sum);
  }, 250);
  const code = await new Promise<unknown>((res) => child.on("close", (c, sig) => res(c ?? sig)));
  clearInterval(poll);
  const m = /BENCH_RESULT (.*)/.exec(stdout);
  const res: Record<string, unknown> = m ? JSON.parse(m[1]!) : {};
  res.exit = code;
  if (provider === "cuda") res.peakVramMB = peakVram;
  if (/fallback to cpu/i.test(stderr)) res.warn = "sherpa fell back to cpu";
  if (!m)
    res.error = (stderr.trim().split("\n").slice(-3).join(" | ") || `exit ${code}`).slice(0, 400);
  return res;
}

async function run(): Promise<void> {
  const only = arg("--only", "");
  const names = arg("--names", "tts-2m,tts-10m,tts-20m,stretch").split(",");
  const threads = Number(arg("--threads", "2"));
  const resultsFile = path.join(outDir, "results.jsonl");
  for (const name of names) {
    const dir = existsSync(path.join(outDir, "audio", `${name}.wav`))
      ? path.join(outDir, "audio")
      : dt3AudioDir;
    const audio = path.join(dir, `${name}.wav`);
    const ref = readFileSync(path.join(dir, `${name}.txt`), "utf8").trim();
    const audioSec = (readFileSync(audio).length - 44) / BYTES_PER_MS / 1000;
    for (const provider of ["cuda", "cpu"].filter((p) => !only || p === only)) {
      const r = await runJob(audio, provider, threads);
      const text = String(r.text ?? "");
      const blocks = (r.blocks as Array<{ words: number }> | undefined) ?? [];
      const b =
        r.text !== undefined
          ? boundaryErrors(
              ref,
              text,
              blocks.map((x) => x.words),
            )
          : null;
      const row = {
        audio: name,
        audioSec: +audioSec.toFixed(1),
        provider,
        threads: provider === "cpu" ? threads : undefined,
        mode: "dt4",
        ...r,
        text: undefined,
        wer: r.text !== undefined ? +(wer(ref, text) * 100).toFixed(2) : undefined,
        werPunct: r.text !== undefined ? +(wer(ref, text, true) * 100).toFixed(2) : undefined,
        boundary: b,
      };
      appendFileSync(resultsFile, JSON.stringify(row) + "\n");
      if (r.text !== undefined)
        writeFileSync(path.join(outDir, `hyp-${name}-${provider}-dt4.txt`), text + "\n");
      console.log(
        [
          name,
          provider,
          row.exit,
          `stop ${(((row.stopMs as number) ?? 0) / 1000).toFixed(2)}s`,
          `live-wait ${(((row.simWaitMs as number) ?? 0) / 1000).toFixed(2)}s`,
          `vram ${row.peakVramMB ?? "-"}`,
          `rss ${row.maxRssMB}`,
          `wer ${row.wer}/${row.werPunct}`,
          `blocks ${JSON.stringify(blocks.map((x) => (x as { sec: number }).sec))}`,
          `boundary ${b ? `${b.boundary.length}/${b.joins} joins ${JSON.stringify(b.atJoins)}` : "-"}`,
          row.error ?? "",
        ].join("\t"),
      );
    }
  }
}

const commands: Record<string, () => Promise<void>> = {
  "build-stretch": buildStretch,
  run,
  job,
};
mkdirSync(outDir, { recursive: true });
const command = commands[process.argv[2] ?? ""];
(command ? command() : Promise.reject(new Error("usage: build-stretch|run|job"))).catch((err) => {
  console.error(err);
  process.exit(1);
});
