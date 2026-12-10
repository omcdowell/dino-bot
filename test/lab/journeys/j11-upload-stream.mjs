// J11 (R11): a photo upload during a stream delays the open chat's tokens by at most 1 RTT.
// Lateness of word k = arrival - k * interval (normalised to the fastest word). The upload's cost is
// the p90 lateness of words that arrive while it runs minus the p90 of words before it started.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { numberedReply } from "../driver/interface.mjs";

const WORDS = 260;
const INTERVAL_MS = 100;
const UPLOAD_AFTER_MS = 6_000;
const PHOTO_BYTES = 800 * 1024;
const PROFILES = JSON.parse(readFileSync(join(import.meta.dirname, "..", "profiles.json"), "utf8"));

const pct = (a, p) => {
  const s = [...a].sort((x, y) => x - y);
  return s.length ? s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))] : null;
};

export default {
  id: "J11",
  title: "photo upload during a stream -> tokens delayed by at most 1 RTT",
  gate: "release",
  profiles: ["bad3g", "loss5"],
  async run({ driver, profile, waitFor, now, sleepUntil }) {
    const rtt = PROFILES[profile].rttMs;
    const failures = [];
    await driver.connect();
    const ref = await driver.createChat({ title: "J11", reply: numberedReply(WORDS), intervalMs: INTERVAL_MS });
    await driver.openChat(ref);
    const arrivals = new Map();
    let done = false;
    const off = driver.onEvent(ref, (e) => {
      if (e.kind === "delta")
        for (const m of String(e.text).matchAll(/\bw(\d+)\b/g)) if (!arrivals.has(Number(m[1]))) arrivals.set(Number(m[1]), e.at);
      if (e.kind === "done") done = true;
    });
    driver.compose(ref, "J11 probe");
    await waitFor(() => arrivals.size > 0, 20_000, "J11 first token");
    const tFirst = Math.min(...arrivals.values());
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
    await waitFor(() => done || arrivals.size >= WORDS, WORDS * INTERVAL_MS + 60_000, "J11 reply done");
    off();
    const late = [...arrivals].map(([k, at]) => ({ at, l: at - k * INTERVAL_MS }));
    const base = Math.min(...late.map((x) => x.l));
    const before = late.filter((x) => x.at < tUp0).map((x) => x.l - base);
    const during = late.filter((x) => x.at >= tUp0 && x.at <= tUp1).map((x) => x.l - base);
    const metrics = {
      rttMs: rtt,
      uploadMs: Math.round(tUp1 - tUp0),
      uploadKBps: Math.round(PHOTO_BYTES / 1024 / ((tUp1 - tUp0) / 1000)),
      progressEvents,
      wordsBefore: before.length,
      wordsDuring: during.length,
      p50Before: Math.round(pct(before, 50)),
      p90Before: Math.round(pct(before, 90)),
      p50During: Math.round(pct(during, 50)),
      p90During: Math.round(pct(during, 90)),
      maxDuring: Math.round(Math.max(...during)),
    };
    metrics.p90DelayMs = metrics.p90During - metrics.p90Before;
    metrics.p50DelayMs = metrics.p50During - metrics.p50Before;
    if (during.length < 5) failures.push(`only ${during.length} words arrived during the upload`);
    if (metrics.p90DelayMs > rtt) failures.push(`tokens delayed ${metrics.p90DelayMs} ms (p90) by the upload > 1 RTT (${rtt} ms)`);
    return { failures, metrics };
  },
};
