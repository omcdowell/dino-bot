// J11 (R11): a photo upload during a stream delays the open chat's tokens by at most 1 RTT.
// A word's delay is its arrival minus the time the daemon emitted it (the agent_stream timestamp).
// One trial's cost is the p90 delay of words the daemon emitted while the upload ran minus the p90 of
// words it emitted before and after, in the same stream on the same link.
// Gate: the median of J11_TRIALS trials' costs must be at most 1 RTT (j11Verdict). One trial's p90 is
// one sample with a long tail: on bad3g, a TCP loss recovery that lands in the upload lifts it past
// 1 RTT on unchanged code (next's window failed 2 of 55 single trials, one of 10 under 16 CPU hogs).
// From those saved runs, a median of 5 fails next's window under 1 % of the time, also under load
// (a median of 3 fails it 2.8 % under load), and every saved head-of-line run (agent_stream held
// while an upload is open: +3.4 to +17.7 s) still fails it. The limit stays 1 RTT.
// Why not lateness against the mock's schedule (k * interval): a loaded host pauses the daemon for
// 0.5-3 s now and then, before or during the upload, and every later word carries that pause, so it
// landed in "during" and failed the check on unchanged code. The daemon's own lateness is reported
// as emitSlipMs and not gated.
// deterministicLoss (see shaping() in lab.mjs): with random 5% loss, each TCP retransmit stall
// (400-700 ms, ~5 words) that happened to land in a window moved that window's p90 by 100-300 ms.
// Containers share the host's clock, so daemon and client timestamps compare directly; a driver on
// another machine compares only within one clock (the difference of two p90s cancels an offset).
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { numberedReply } from "../driver/interface.mjs";

const WORDS = 360;
const INTERVAL_MS = 100;
const UPLOAD_AFTER_MS = 6_000;
const PHOTO_BYTES = 800 * 1024;
const PROFILES = JSON.parse(readFileSync(join(import.meta.dirname, "..", "profiles.json"), "utf8"));

export const J11_TRIALS = 5;

const median = (a) => {
  const s = [...a].sort((x, y) => x - y);
  return s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2;
};

/**
 * J11's verdict over its trials (one client result each: { ok, failures, metrics } or { ok: false,
 * error }). Fails if there are not `trials` results, if any trial broke (no result, upload failed, no
 * timestamps, too few words during the upload), or if the median of the trials' p90DelayMs is over
 * 1 RTT. A single trial over 1 RTT does not fail on its own.
 */
export function j11Verdict(results, rttMs, trials = J11_TRIALS) {
  const failures = [];
  if (results.length !== trials) failures.push(`${results.length} trials ran, ${trials} expected`);
  results.forEach((r, i) => {
    for (const f of r?.failures ?? [r?.error ?? "no result"]) failures.push(`trial ${i + 1}: ${f}`);
    if (!Number.isFinite(r?.metrics?.p90DelayMs)) failures.push(`trial ${i + 1}: no p90 delay`);
  });
  const deltas = results.map((r) => r?.metrics?.p90DelayMs).filter(Number.isFinite);
  const p90DelayMs = deltas.length ? median(deltas) : null;
  if (p90DelayMs !== null && p90DelayMs > rttMs)
    failures.push(`tokens delayed ${p90DelayMs} ms (median of ${deltas.length} trials' p90) by the upload > 1 RTT (${rttMs} ms)`);
  const up = results.map((r) => r?.metrics?.uploadMs).filter(Number.isFinite);
  return {
    ok: failures.length === 0,
    failures,
    metrics: { rttMs, p90DelayMs, trialP90DelayMs: deltas, uploadMs: up.length ? median(up) : null, trials: results.map((r) => r?.metrics ?? null) },
  };
}

const pct = (a, p) => {
  const s = [...a].sort((x, y) => x - y);
  return s.length ? s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))] : null;
};

export default {
  id: "J11",
  title: "photo upload during a stream -> tokens delayed by at most 1 RTT",
  gate: "release",
  profiles: ["bad3g", "loss5"],
  deterministicLoss: true,
  // lab.mjs runs J11_TRIALS client runs on one lab and gates on verdict(); each run is one trial.
  trials: J11_TRIALS,
  verdict: (results, profile) => j11Verdict(results, PROFILES[profile].rttMs),
  async run({ driver, profile, waitFor, now, sleepUntil }) {
    const rtt = PROFILES[profile].rttMs;
    const failures = [];
    await driver.connect();
    const ref = await driver.createChat({ title: "J11", reply: numberedReply(WORDS), intervalMs: INTERVAL_MS });
    await driver.openChat(ref);
    const words = new Map(); // k -> { at, sentAt }
    let done = false;
    const off = driver.onEvent(ref, (e) => {
      if (e.kind === "delta")
        for (const m of String(e.text).matchAll(/\bw(\d+)\b/g))
          if (!words.has(Number(m[1]))) words.set(Number(m[1]), { at: e.at, sentAt: e.sentAt });
      if (e.kind === "done") done = true;
    });
    driver.compose(ref, "J11 probe");
    await waitFor(() => words.size > 0, 20_000, "J11 first token");
    const tFirst = Math.min(...[...words.values()].map((w) => w.at));
    await sleepUntil(tFirst + UPLOAD_AFTER_MS);
    const tUp0 = now();
    let progressEvents = 0;
    const res = await driver.upload({
      fileName: "photo.jpg",
      mimeType: "image/jpeg",
      bytes: randomBytes(PHOTO_BYTES),
      resumeKey: `j11-${tUp0}`,
      onProgress: () => { progressEvents += 1; },
    });
    const tUp1 = now();
    if (!res?.file) failures.push(`upload failed: ${res?.error}`);
    await waitFor(() => done || words.size >= WORDS, WORDS * INTERVAL_MS + 60_000, "J11 reply done");
    off();
    const all = [...words].map(([k, w]) => ({ k, ...w, d: w.at - w.sentAt }));
    if (all.some((w) => !Number.isFinite(w.sentAt))) failures.push("a delta carried no daemon timestamp");
    const during = all.filter((w) => w.sentAt >= tUp0 && w.sentAt <= tUp1).map((w) => w.d);
    const baseline = all.filter((w) => w.sentAt < tUp0 || w.sentAt > tUp1).map((w) => w.d);
    const floor = Math.min(...all.map((w) => w.d));
    // The daemon's own lateness against the mock's schedule (timer drift, host load, a blocked event
    // loop), across the upload. Reported, not gated: it moves with host load.
    const sched = (w) => w.sentAt - w.k * INTERVAL_MS;
    const lagBefore = pct(all.filter((w) => w.sentAt < tUp0).map(sched), 50);
    const lagAfter = pct(all.filter((w) => w.sentAt > tUp1).map(sched), 50);
    const metrics = {
      rttMs: rtt,
      uploadMs: Math.round(tUp1 - tUp0),
      uploadKBps: Math.round(PHOTO_BYTES / 1024 / ((tUp1 - tUp0) / 1000)),
      progressEvents,
      wordsBaseline: baseline.length,
      wordsDuring: during.length,
      p50Baseline: Math.round(pct(baseline, 50) - floor),
      p90Baseline: Math.round(pct(baseline, 90) - floor),
      p50During: Math.round(pct(during, 50) - floor),
      p90During: Math.round(pct(during, 90) - floor),
      maxDuring: Math.round(Math.max(...during) - floor),
      emitSlipMs: Math.round(lagAfter - lagBefore),
    };
    metrics.p90DelayMs = metrics.p90During - metrics.p90Baseline;
    metrics.p50DelayMs = metrics.p50During - metrics.p50Baseline;
    if (during.length < 5) failures.push(`only ${during.length} words were emitted during the upload`);
    return { failures, metrics };
  },
};
