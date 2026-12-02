/**
 * Offline bench for "transcribe the whole dictation as one block" (DT3 dictation-oneblock).
 *
 * Usage (from packages/server):
 *   npx tsx scripts/dictation-oneblock-bench.ts build [--out /tmp/dictation-oneblock]
 *   npx tsx scripts/dictation-oneblock-bench.ts run   [--out ...] [--only cuda|cpu] [--lengths 1,2,5,10,20]
 *   npx tsx scripts/dictation-oneblock-bench.ts job --audio X.wav --provider cuda|cpu --mode M
 *
 * build: Kokoro (local TTS) sentences, one voice, concatenated with natural pauses (short
 *   between sentences, longer between paragraphs, the odd 3-5 s "thinking" pause) over a
 *   ~-55 dBFS noise floor, cut at sentence boundaries to 1/2/5/10/20 min. Writes .wav + .txt
 *   (reference transcript). Copies one real recording from ~/voice-corpus/paseo (read only).
 *
 * run: one child process per (audio, provider, mode) so a CUDA OOM (onnxruntime aborts the
 *   process) or a CPU OOM (child runs in a systemd --user scope with MemoryMax) only kills the
 *   child. Peak VRAM = nvidia-smi compute-app memory of pids that were not present before the
 *   job started (the live daemon's worker is excluded). Peak RSS = child's maxRSS.
 *
 * Modes:
 *   oneblock      whole file, one decode (engine maxCudaAudioSeconds = Infinity, no CPU fallback)
 *   chunked15     the real DictationStreamManager with DT2 pause-aligned 15 s auto-commit; audio
 *                 fed as fast as possible, so every segment committed before stop is already
 *                 decoded; "after stop" = handleFinish -> dictation_stream_final.
 *   blocks:<sec>  split only at silences >= 0.6 s into blocks of at most <sec>, decode each block
 *                 alone and join. Reports both "all at stop" and "last block only" (earlier
 *                 blocks decoded in the background while the user keeps talking).
 *
 * GPU uses the fp32 Parakeet export (int8 has no CUDA kernels), CPU uses int8, as in the daemon.
 * CUDA libs come from PASEO_STT_CUDA_LIBRARY_PATH in ~/.config/paseo/daemon.env (read only).
 */
import { execFileSync, spawn, spawnSync } from "node:child_process";
import {
  appendFileSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pino from "pino";

const RATE = 16000;
const BYTES_PER_MS = (RATE * 2) / 1000;

function arg(name: string, fallback: string): string {
  const i = process.argv.indexOf(name);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1]! : fallback;
}

const modelsDir = arg("--models-dir", path.join(os.homedir(), ".paseo", "models", "local-speech"));
const outDir = arg("--out", path.join(os.tmpdir(), "dictation-oneblock"));
const audioDir = path.join(outDir, "audio");
const logger = pino({ level: "silent" });
const int8Dir = path.join(modelsDir, "sherpa-onnx-nemo-parakeet-tdt-0.6b-v2-int8");
const fp32Dir = path.join(modelsDir, "sherpa-onnx-nemo-parakeet-tdt-0.6b-v2-fp32");

// ---------------------------------------------------------------- shared helpers

/** WAV writer (PCM16 mono 16 kHz). */
export function wav(pcm: Buffer): Buffer {
  const h = Buffer.alloc(44);
  h.write("RIFF", 0);
  h.writeUInt32LE(36 + pcm.length, 4);
  h.write("WAVEfmt ", 8);
  h.writeUInt32LE(16, 16);
  h.writeUInt16LE(1, 20);
  h.writeUInt16LE(1, 22);
  h.writeUInt32LE(RATE, 24);
  h.writeUInt32LE(RATE * 2, 28);
  h.writeUInt16LE(2, 32);
  h.writeUInt16LE(16, 34);
  h.write("data", 36);
  h.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([h, pcm]);
}

/** Seeded PRNG (mulberry32) so the corpus is reproducible. */
export function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Word error rate; with punct, "mode." != "mode" and "Can" != "can". */
export function wer(ref: string, hyp: string, punct = false): number {
  const NUM: Record<string, string> = {
    "3": "three",
    "6": "six",
    "7": "seven",
    "10": "ten",
    "15": "fifteen",
    "30": "thirty",
  };
  const norm = (s0: string) => {
    const s = s0.replace(/\b(3|6|7|10|15|30)\b/g, (d) => NUM[d]!);
    return punct
      ? s
          .replace(/[^A-Za-z'.,?! ]/g, " ")
          .replace(/([.,?!])/g, " $1")
          .split(/\s+/)
          .filter(Boolean)
      : s
          .toLowerCase()
          .replace(/[^a-z' ]/g, " ")
          .split(/\s+/)
          .filter(Boolean);
  };
  const r = norm(ref);
  const h = norm(hyp);
  let prev = Array.from({ length: h.length + 1 }, (_, j) => j);
  for (let i = 1; i <= r.length; i++) {
    const cur = [i];
    for (let j = 1; j <= h.length; j++)
      cur[j] = Math.min(
        prev[j]! + 1,
        cur[j - 1]! + 1,
        prev[j - 1]! + (r[i - 1] === h[j - 1] ? 0 : 1),
      );
    prev = cur;
  }
  return prev[h.length]! / Math.max(1, r.length);
}

/**
 * Silence runs >= minMs: 10 ms windows whose RMS is under max(floor, 4 x the 10th percentile
 * window RMS) (i.e. relative to the recording's own noise floor). Returns [startByte, endByte].
 */
export function findSilences(pcm: Buffer, minMs = 600): Array<[number, number]> {
  const win = 10 * BYTES_PER_MS;
  const n = Math.floor(pcm.length / win);
  const rms = new Float64Array(n);
  for (let w = 0; w < n; w++) {
    let s = 0;
    for (let o = w * win; o < (w + 1) * win; o += 2) {
      const v = pcm.readInt16LE(o);
      s += v * v;
    }
    rms[w] = Math.sqrt(s / (win / 2));
  }
  const sorted = Float64Array.from(rms).sort();
  const floor = sorted[Math.floor(n * 0.1)] ?? 0;
  const thr = Math.max(60, floor * 4);
  const out: Array<[number, number]> = [];
  let start = -1;
  for (let w = 0; w <= n; w++) {
    const quiet = w < n && rms[w]! < thr;
    if (quiet && start < 0) start = w;
    if (!quiet && start >= 0) {
      if ((w - start) * 10 >= minMs) out.push([start * win, w * win]);
      start = -1;
    }
  }
  return out;
}

/** Split at the midpoint of silences >= minMs; blocks at most maxSec unless no silence exists. */
export function splitAtSilences(pcm: Buffer, maxSec: number, minMs = 600): Buffer[] {
  const maxBytes = maxSec * RATE * 2;
  const cuts = findSilences(pcm, minMs).map(([a, b]) => (Math.floor((a + b) / 2) & ~1) as number);
  const blocks: Buffer[] = [];
  let start = 0;
  while (pcm.length - start > maxBytes) {
    // last silence that keeps the block <= maxSec; if none, first silence after; else hard cut
    const within = cuts.filter((c) => c > start && c - start <= maxBytes);
    const after = cuts.find((c) => c - start > maxBytes);
    const cut = within.length ? within[within.length - 1]! : (after ?? start + maxBytes);
    blocks.push(pcm.subarray(start, cut));
    start = cut;
  }
  blocks.push(pcm.subarray(start));
  return blocks;
}

// ---------------------------------------------------------------- build

export const SENTENCES = [
  "Please open the settings page and turn on dark mode.",
  "Can you rename the function to parse config.",
  "I think the bug is in the websocket reconnect logic.",
  "Run the tests again and tell me which ones fail.",
  "Add a comment explaining why we retry three times.",
  "Move the button to the left side of the toolbar.",
  "Check whether the cache is cleared on logout.",
  "Then commit the change with a short message.",
  "Make sure the timeout is set to thirty seconds.",
  "After that, update the changelog and bump the version.",
  "Finally, deploy it to staging and let me know how it goes.",
  "So the main thing I want to talk about today is how we handle long recordings.",
  "Right now the audio gets cut into pieces every fifteen seconds or so.",
  "That works most of the time, but sometimes a word lands right on the cut.",
  "When that happens the sentence ends in the wrong place and the punctuation looks odd.",
  "I would rather wait a little longer at the end and get a clean transcript.",
  "Let me explain what I actually need from the new design.",
  "First, the phone should keep recording for as long as I keep talking.",
  "Second, nothing should be lost when I tap the stop button.",
  "Third, the final text should read like something a person wrote.",
  "If the server is busy, it is fine to show a spinner for a few seconds.",
  "What I do not want is a transcript with half sentences glued together.",
  "Another thing to look at is the memory use on the graphics card.",
  "The card only has six gigabytes and the daemon already uses a big part of it.",
  "We should find out how long a single block can be before it runs out of memory.",
  "If it fails, the server should fall back to the processor instead of crashing.",
  "I also want to know how accurate the long transcripts are compared to the short ones.",
  "Please write all of this up in a short report with a clear table.",
  "Keep the language simple so that I can read it on my phone.",
  "On a different topic, the release notes for the next build are still missing.",
  "Could you draft them and send them to me before the end of the day.",
  "Mention the new avatar switcher and the faster startup time.",
  "Leave out the internal refactoring, nobody outside the team cares about that.",
  "The login screen still flashes white for a moment on older phones.",
  "I noticed it again this morning while I was waiting for the train.",
  "It is a small thing, but it makes the whole app feel a bit cheap.",
  "Maybe we can keep the splash screen up until the first frame is ready.",
  "Another option is to paint the background color before the view loads.",
  "Try both approaches and pick whichever one is simpler to maintain.",
  "While you are in there, check the font sizes on the settings screen.",
  "Some of the labels are too small to read without glasses.",
  "Use the same scale that we use for the chat bubbles.",
  "Let me think about the next part for a moment.",
  "Okay, the next part is about the notification sound.",
  "People keep telling me the sound is too loud and too long.",
  "Find something softer, maybe a short click or a gentle chime.",
  "Make it optional as well, with a switch in the settings.",
  "The default should be on, because most people never change settings.",
  "Now about the search feature, it is still far too slow.",
  "When I type a word, it takes almost a second before anything shows up.",
  "We could build an index when the app starts and keep it in memory.",
  "Or we could search on the server and only send back the top results.",
  "I do not have a strong opinion, so look at the numbers and decide.",
  "Whatever you choose, please add a test that covers the slow case.",
  "There is also a strange bug with the scroll position in long chats.",
  "When a new message arrives, the view sometimes jumps back to the top.",
  "It only happens when the keyboard is open, which is a useful clue.",
  "My guess is that the layout is measured twice and the second value is wrong.",
  "Add some logging around the scroll handler so we can see what happens.",
  "Then send me a build and I will try to reproduce it on my phone.",
  "Before I forget, the backup job failed again last night.",
  "The error said the disk was full, but there should be plenty of space.",
  "Check whether old snapshots are being cleaned up the way they should be.",
  "If not, write a small script that keeps only the last seven days.",
  "That should be enough for now, but keep an eye on it this week.",
  "One more idea, and this one is not urgent at all.",
  "It would be nice to have a weekly summary of what the bots have done.",
  "Just a short list, sent every Monday morning, with links to the details.",
  "Think about how that could work and tell me if it is a lot of effort.",
  "I think that covers everything I wanted to say for today.",
  "Thanks for listening, and let me know if anything is unclear.",
  "Actually, wait, there is one more thing about the voice mode.",
  "Sometimes it answers before I have finished my sentence.",
  "The pause detection seems to be a little too eager.",
  "Could we make the waiting time a bit longer, or make it adjust to how I speak.",
  "Some people talk slowly and take long breaks in the middle of a thought.",
  "The assistant should not jump in during those breaks.",
  "Test it with a few recordings where the speaker hesitates a lot.",
  "And please keep the old behavior behind a setting, just in case.",
  "Alright, that really is everything, talk to you later.",
];

async function build(): Promise<void> {
  const { SherpaOnnxTTS } =
    await import("../src/server/speech/providers/local/sherpa/sherpa-tts.js");
  const { parsePcm16MonoWav } = await import("../src/server/speech/audio.js");
  mkdirSync(path.join(audioDir, "tts"), { recursive: true });
  const tts = new SherpaOnnxTTS(
    { preset: "kokoro-en-v0_19", modelDir: path.join(modelsDir, "kokoro-en-v0_19"), numThreads: 8 },
    logger,
  );
  const clip = async (i: number): Promise<Buffer> => {
    const wav16 = path.join(audioDir, "tts", `s${i}.wav`);
    if (!existsSync(wav16)) {
      const res = await tts.synthesizeSpeech(SENTENCES[i]!);
      const parts: Buffer[] = [];
      for await (const c of res.stream) parts.push(Buffer.from(c as Buffer));
      const rate = Number(/rate=(\d+)/.exec(res.format)?.[1] ?? 24000);
      const raw = path.join(audioDir, "tts", `s${i}.s16`);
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
    // trim the TTS's own leading/trailing silence so our pauses are the only pauses
    const pcm = parsePcm16MonoWav(readFileSync(wav16)).pcm16;
    const sil = findSilences(pcm, 10);
    const lead = sil[0] && sil[0][0] === 0 ? sil[0][1] : 0;
    const last = sil[sil.length - 1];
    const tail = last && last[1] >= pcm.length - 20 * BYTES_PER_MS ? last[0] : pcm.length;
    return pcm.subarray(
      Math.max(0, lead - 40 * BYTES_PER_MS) & ~1,
      Math.min(pcm.length, tail + 60 * BYTES_PER_MS) & ~1,
    );
  };
  const clips: Buffer[] = [];
  for (let i = 0; i < SENTENCES.length; i++) clips.push(await clip(i));
  tts.free();
  const uniqueSec = clips.reduce((s, c) => s + c.length, 0) / BYTES_PER_MS / 1000;
  console.log(`synthesised ${clips.length} sentences, ${uniqueSec.toFixed(0)} s of speech`);

  // monologue: paragraphs of 3-6 sentences; 0.25-0.7 s between sentences, 1.0-2.5 s between
  // paragraphs, 1 in 6 paragraph breaks is a 3-5 s thinking pause. Sentences cycle in a
  // shuffled order (re-shuffled each pass) so long files repeat content but not sequences.
  const r = rng(42);
  const parts: Buffer[] = [];
  const refs: Array<{ endByte: number; text: string }> = [];
  let bytes = 0;
  let order: number[] = [];
  let inPara = 0;
  let paraLen = 4;
  const pause = (ms: number) => Buffer.alloc(Math.round(ms * BYTES_PER_MS) & ~1);
  parts.push(pause(500));
  bytes += parts[0]!.length;
  while (bytes < 20.2 * 60 * RATE * 2) {
    if (!order.length) {
      order = SENTENCES.map((_, i) => i);
      for (let i = order.length - 1; i > 0; i--) {
        const j = Math.floor(r() * (i + 1));
        [order[i], order[j]] = [order[j]!, order[i]!];
      }
    }
    const i = order.shift()!;
    parts.push(clips[i]!);
    bytes += clips[i]!.length;
    refs.push({ endByte: bytes, text: SENTENCES[i]! });
    inPara += 1;
    let ms: number;
    if (inPara >= paraLen) {
      inPara = 0;
      paraLen = 3 + Math.floor(r() * 4);
      ms = r() < 1 / 6 ? 3000 + r() * 2000 : 1000 + r() * 1500;
    } else ms = 250 + r() * 450;
    const p = pause(ms);
    parts.push(p);
    bytes += p.length;
  }
  const all = Buffer.concat(parts);
  // noise floor ~ -55 dBFS (gaussian, sigma 55) so silence is not digital zero
  for (let o = 0; o < all.length; o += 2) {
    const g = Math.sqrt(-2 * Math.log(r() || 1e-9)) * Math.cos(2 * Math.PI * r());
    all.writeInt16LE(Math.max(-32768, Math.min(32767, all.readInt16LE(o) + Math.round(g * 55))), o);
  }
  for (const min of arg("--lengths", "1,2,5,10,20").split(",").map(Number)) {
    const target = min * 60 * RATE * 2;
    // last sentence that ends before target, plus 400 ms tail
    const upto = refs.filter((x) => x.endByte <= target);
    const end = Math.min(all.length, upto[upto.length - 1]!.endByte + 400 * BYTES_PER_MS);
    writeFileSync(path.join(audioDir, `tts-${min}m.wav`), wav(all.subarray(0, end)));
    writeFileSync(path.join(audioDir, `tts-${min}m.txt`), upto.map((x) => x.text).join(" ") + "\n");
    console.log(
      `tts-${min}m: ${(end / BYTES_PER_MS / 1000).toFixed(1)} s, ${upto.length} sentences`,
    );
  }

  // one real recording (read only): the longest wav in ~/voice-corpus/paseo
  const corpus = path.join(os.homedir(), "voice-corpus", "paseo");
  const wavs: string[] = [];
  const walk = (d: string) => {
    if (!existsSync(d)) return;
    for (const e of readdirSync(d, { withFileTypes: true })) {
      if (e.isDirectory()) walk(path.join(d, e.name));
      else if (e.name.endsWith(".wav")) wavs.push(path.join(d, e.name));
    }
  };
  walk(corpus);
  wavs.sort((a, b) => readFileSync(b).length - readFileSync(a).length);
  if (wavs[0]) {
    copyFileSync(wavs[0], path.join(audioDir, "real.wav"));
    copyFileSync(wavs[0].replace(/\.wav$/, ".txt"), path.join(audioDir, "real.txt"));
    console.log(`real: ${wavs[0]} (ref = the daemon's own transcript, not human-checked)`);
  }
}

// ---------------------------------------------------------------- job (child)

async function job(): Promise<void> {
  const { SherpaOfflineRecognizerEngine } =
    await import("../src/server/speech/providers/local/sherpa/sherpa-offline-recognizer.js");
  const { SherpaParakeetRealtimeTranscriptionSession } =
    await import("../src/server/speech/providers/local/sherpa/sherpa-parakeet-realtime-session.js");
  const { DictationStreamManager } =
    await import("../src/server/dictation/dictation-stream-manager.js");
  const { parsePcm16MonoWav, pcm16lePeakAbs, pcm16leToFloat32 } =
    await import("../src/server/speech/audio.js");
  const provider = arg("--provider", "cpu") as "cpu" | "cuda";
  const mode = arg("--mode", "oneblock");
  const threads = Number(arg("--threads", "2"));
  const audio = arg("--audio", "");
  const pcm = parsePcm16MonoWav(readFileSync(audio)).pcm16;
  const dir = provider === "cuda" ? fp32Dir : int8Dir;
  const sfx = provider === "cuda" ? "" : ".int8";
  const t0 = performance.now();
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
      maxCudaAudioSeconds: Number.POSITIVE_INFINITY,
    },
    logger,
  );
  // same gain rule as SherpaOnnxParakeetSTT / realtime session
  const decode = (p: Buffer): string => {
    const peak = pcm16lePeakAbs(p) / 32768;
    const gain = peak > 0 && peak < 0.6 ? Math.min(50, 0.6 / peak) : 1;
    const s = engine.createStream();
    try {
      engine.acceptWaveform(s, RATE, pcm16leToFloat32(p, gain));
      engine.decode(s);
      const r = engine.getResult(s);
      return String(typeof r === "object" && r && "text" in r ? r.text : (r ?? "")).trim();
    } finally {
      s.free?.();
    }
  };
  decode(pcm.subarray(0, Math.min(pcm.length, 5 * RATE * 2))); // warm-up (CUDA init, autotune)
  const loadMs = performance.now() - t0;
  const out: Record<string, unknown> = { loadMs };
  if (mode === "oneblock") {
    const t = performance.now();
    out.text = decode(pcm);
    out.stopMs = performance.now() - t;
    out.totalMs = out.stopMs;
  } else if (mode.startsWith("blocks:")) {
    const blocks = splitAtSilences(pcm, Number(mode.slice(7)));
    const texts: string[] = [];
    const ms: number[] = [];
    for (const b of blocks) {
      const t = performance.now();
      texts.push(decode(b));
      ms.push(performance.now() - t);
    }
    out.text = texts.join(" ");
    out.totalMs = ms.reduce((a, b) => a + b, 0);
    out.stopMs = out.totalMs; // decode everything at stop
    out.lastBlockMs = ms[ms.length - 1];
    out.blocks = blocks.map((b) => +(b.length / BYTES_PER_MS / 1000).toFixed(1));
  } else if (mode === "chunked15") {
    const stt = {
      id: "local",
      createSession: () => new SherpaParakeetRealtimeTranscriptionSession({ engine }),
      transcribeAudio: async () => {
        throw new Error("unused");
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
      autoCommitSeconds: 15,
      finalTimeoutMs: 600_000,
      emit: (msg: { type: string; payload: { text?: string; error?: string } }) => {
        if (msg.type === "dictation_stream_final") resolveFinal(msg.payload.text ?? "");
        if (msg.type === "dictation_stream_error") rejectFinal(new Error(msg.payload.error));
      },
    } as never);
    const format = "audio/pcm;rate=16000;bits=16";
    const t = performance.now();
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
    // let any in-flight segment decode settle, as it would during real-time speech
    await new Promise((r) => setTimeout(r, 50));
    const ts = performance.now();
    await mgr.handleFinish("d1", seq - 1);
    out.text = await final;
    out.stopMs = performance.now() - ts;
    out.totalMs = performance.now() - t;
  } else throw new Error(`unknown mode ${mode}`);
  out.maxRssMB = Math.round(process.resourceUsage().maxRSS / 1024);
  process.stdout.write(`\nBENCH_RESULT ${JSON.stringify(out)}\n`);
  engine.free();
}

// ---------------------------------------------------------------- run (orchestrator)

export function cudaLibraryPath(): string {
  const env = readFileSync(path.join(os.homedir(), ".config", "paseo", "daemon.env"), "utf8");
  return /^PASEO_STT_CUDA_LIBRARY_PATH=(.*)$/m.exec(env)?.[1]?.trim() ?? "";
}

export function gpuApps(): Map<number, number> {
  const r = spawnSync(
    "nvidia-smi",
    ["--query-compute-apps=pid,used_memory", "--format=csv,noheader,nounits"],
    {
      encoding: "utf8",
    },
  );
  const m = new Map<number, number>();
  for (const line of (r.stdout ?? "").split("\n")) {
    const [pid, mb] = line.split(",").map((s) => Number(s.trim()));
    if (pid) m.set(pid, mb ?? 0);
  }
  return m;
}

async function runJob(
  audio: string,
  provider: string,
  mode: string,
  threads: number,
): Promise<Record<string, unknown>> {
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
  const self = fileURLToPath(import.meta.url);
  const baseline = new Set(gpuApps().keys());
  const t = performance.now();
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
      self,
      "job",
      "--audio",
      audio,
      "--provider",
      provider,
      "--mode",
      mode,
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
  const code = await new Promise<number | null>((res) =>
    child.on("close", (c, sig) => res(c ?? (sig as never))),
  );
  clearInterval(poll);
  const m = /BENCH_RESULT (.*)/.exec(stdout);
  const res: Record<string, unknown> = m ? JSON.parse(m[1]!) : {};
  res.exit = code;
  res.wallMs = performance.now() - t;
  if (provider === "cuda") res.peakVramMB = peakVram;
  if (/fallback to cpu/i.test(stderr)) res.warn = "sherpa fell back to cpu";
  if (!m)
    res.error = (stderr.trim().split("\n").slice(-3).join(" | ") || `exit ${code}`).slice(0, 400);
  return res;
}

async function run(): Promise<void> {
  const only = arg("--only", "");
  const lengths = arg("--lengths", "real,1,2,5,10,20").split(",");
  const modes = arg("--modes", "oneblock,chunked15,blocks:120,blocks:300").split(",");
  const threads = Number(arg("--threads", "2"));
  const providers = ["cuda", "cpu"].filter((p) => !only || p === only);
  const resultsFile = path.join(outDir, "results.jsonl");
  for (const len of lengths) {
    const name = len === "real" ? "real" : `tts-${len}m`;
    const audio = path.join(audioDir, `${name}.wav`);
    const ref = readFileSync(path.join(audioDir, `${name}.txt`), "utf8").trim();
    const audioSec = (readFileSync(audio).length - 44) / BYTES_PER_MS / 1000;
    for (const provider of providers) {
      for (const mode of modes) {
        // blocks:N on audio shorter than N is identical to oneblock
        if (mode.startsWith("blocks:") && audioSec <= Number(mode.slice(7))) continue;
        const r = await runJob(audio, provider, mode, threads);
        const text = String(r.text ?? "");
        const row = {
          audio: name,
          audioSec: +audioSec.toFixed(1),
          provider,
          threads: provider === "cpu" ? threads : undefined,
          mode,
          ...r,
          text: undefined,
          rtf: r.totalMs ? +((r.totalMs as number) / 1000 / audioSec).toFixed(4) : undefined,
          wer: r.text !== undefined ? +(wer(ref, text) * 100).toFixed(2) : undefined,
          werPunct: r.text !== undefined ? +(wer(ref, text, true) * 100).toFixed(2) : undefined,
        };
        appendFileSync(resultsFile, JSON.stringify(row) + "\n");
        if (r.text !== undefined)
          writeFileSync(
            path.join(outDir, `hyp-${name}-${provider}-${mode.replace(":", "")}.txt`),
            text + "\n",
          );
        console.log(
          [
            name,
            provider,
            mode,
            row.exit,
            `stop ${((row.stopMs as number) / 1000 || 0).toFixed(2)}s`,
            `rtf ${row.rtf}`,
            `vram ${row.peakVramMB ?? "-"}`,
            `rss ${row.maxRssMB}`,
            `wer ${row.wer}/${row.werPunct}`,
            row.error ?? "",
          ].join("\t"),
        );
      }
    }
  }
}

const isMain = fileURLToPath(import.meta.url) === path.resolve(process.argv[1] ?? "");
const commands: Record<string, () => Promise<void>> = { build, run, job };

if (isMain) {
  mkdirSync(outDir, { recursive: true });
  const command = commands[process.argv[2] ?? ""];
  (command ? command() : Promise.reject(new Error("usage: build|run|job"))).catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
