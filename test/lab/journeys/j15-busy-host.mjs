// J15: several agents stream while the open chat streams too -> the open chat's words stay on time,
// and every chat's reply arrives whole. A word's lateness is its arrival minus the time the daemon
// emitted it (the agent_stream timestamp), less the fastest word's (as J11): the time the daemon took
// to get it onto the wire and the link took to carry it. Not arrival - k * interval: a loaded host
// pauses the daemon (or the mock's timer) for 0.5-3 s now and then, and every later word carried that
// pause. The daemon's own lateness against the mock's schedule is reported apart (emitSlipMs).
// Background chats are followed (their timelines observed) but the open chat is the one opened last,
// which is the daemon's focus.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { gapsAndRepeats, numberedReply } from "../driver/interface.mjs";

const BACKGROUND = 4;
const BG_WORDS = 400;
const BG_INTERVAL_MS = 25;
const FG_WORDS = 160;
const FG_INTERVAL_MS = 50;
const PROFILES = JSON.parse(readFileSync(join(import.meta.dirname, "..", "profiles.json"), "utf8"));

const pct = (a, p) => {
  const s = [...a].sort((x, y) => x - y);
  return s.length ? s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))] : null;
};

function watch(driver, ref) {
  const state = { arrivals: new Map(), done: false, first: null }; // arrivals: k -> { at, sentAt }
  state.off = driver.onEvent(ref, (e) => {
    if (e.kind === "delta") {
      state.first ??= e.at;
      for (const m of String(e.text).matchAll(/\bw(\d+)\b/g)) if (!state.arrivals.has(Number(m[1]))) state.arrivals.set(Number(m[1]), { at: e.at, sentAt: e.sentAt });
    }
    if (e.kind === "done" && state.first !== null) state.done = true;
  });
  return state;
}

export default {
  id: "J15",
  title: "4 agents streaming beside the open chat -> its words stay on time, every reply whole",
  gate: "release",
  profiles: ["bad3g"],
  async run({ driver, profile, waitFor, now }) {
    const rtt = PROFILES[profile].rttMs;
    const failures = [];
    await driver.connect();
    const background = [];
    for (let i = 0; i < BACKGROUND; i += 1) {
      const ref = await driver.createChat({ title: `J15 bg ${i}`, reply: numberedReply(BG_WORDS), intervalMs: BG_INTERVAL_MS });
      await driver.openChat(ref);
      background.push({ ref, state: watch(driver, ref) });
    }
    const fg = await driver.createChat({ title: "J15 open", reply: numberedReply(FG_WORDS), intervalMs: FG_INTERVAL_MS });
    await driver.openChat(fg);
    const fgState = watch(driver, fg);
    for (const [i, b] of background.entries()) driver.compose(b.ref, `J15 bg probe ${i}`);
    await waitFor(() => background.every((b) => b.state.first !== null), 30_000, "J15 background streams started");
    const t0 = now();
    driver.compose(fg, "J15 probe");
    const fgEngineMs = FG_WORDS * FG_INTERVAL_MS;
    await waitFor(() => fgState.done, fgEngineMs + 60_000, "J15 open chat done");
    const tDone = now();
    await waitFor(() => background.every((b) => b.state.done), BG_WORDS * BG_INTERVAL_MS + 120_000, "J15 background done");
    for (const s of [fgState, ...background.map((b) => b.state)]) s.off();

    const words = [...fgState.arrivals].map(([k, w]) => ({ k, ...w }));
    if (words.some((w) => !Number.isFinite(w.sentAt))) failures.push("a delta carried no daemon timestamp");
    const late = words.map((w) => w.at - w.sentAt);
    const base = Math.min(...late);
    const lateness = late.map((l) => l - base);
    // The daemon's lateness against the mock's schedule: reported, not gated (it moves with host load).
    const sched = words.map((w) => w.sentAt - w.k * FG_INTERVAL_MS);
    const schedBase = Math.min(...sched);
    const metrics = {
      rttMs: rtt,
      firstTokenMs: Math.round(fgState.first - t0),
      doneAfterEngineMs: Math.round(tDone - t0 - fgEngineMs),
      p50LateMs: Math.round(pct(lateness, 50)),
      p90LateMs: Math.round(pct(lateness, 90)),
      maxLateMs: Math.round(Math.max(...lateness)),
      emitSlipP90Ms: Math.round(pct(sched, 90) - schedBase),
      emitSlipMaxMs: Math.round(Math.max(...sched) - schedBase),
    };
    const fgSeen = gapsAndRepeats(driver.visibleText(fg), FG_WORDS);
    if (fgSeen.missing || fgSeen.repeated) failures.push(`open chat: ${fgSeen.missing} missing, ${fgSeen.repeated} repeated words`);
    for (const [i, b] of background.entries()) {
      const t = await driver.transcript(b.ref);
      const text = t.filter((m) => m.role === "assistant").map((m) => m.text).join("");
      const seen = gapsAndRepeats(text, BG_WORDS);
      if (seen.missing || seen.repeated) failures.push(`background ${i} transcript: ${seen.missing} missing, ${seen.repeated} repeated words`);
    }
    return { failures, metrics };
  },
};
