// J3: a 10 s blackout mid-stream -> the reply resumes with no gaps and no repeats on screen, and the
// settled transcript has the whole reply once.
import { numberedReply, gapsAndRepeats } from "../driver/interface.mjs";

const WORDS = 150;
const INTERVAL_MS = 100; // 15 s of streaming
const DOWN_AFTER_MS = 3_000;

export default {
  id: "J3",
  title: "10 s blackout mid-stream -> resume with no gaps and no duplicates",
  gate: "merge",
  profiles: ["bad3g"],
  async run({ driver, link, budgets, waitFor, now, sleepUntil }) {
    const b = budgets.journeys.J3;
    const failures = [];
    await driver.connect();
    const ref = await driver.createChat({ title: "J3", reply: numberedReply(WORDS), intervalMs: INTERVAL_MS });
    await driver.openChat(ref);
    let tFirst = null;
    let done = false;
    let dropped = false;
    const offS = driver.onStatus((s) => { if (s === "down") dropped = true; });
    const off = driver.onEvent(ref, (e) => {
      if (e.kind === "delta" && tFirst === null) tFirst = e.at;
      if (e.kind === "done") done = true;
    });
    driver.compose(ref, "J3 probe");
    await waitFor(() => tFirst !== null, 15_000, "J3 first token");
    await sleepUntil(tFirst + DOWN_AFTER_MS);
    link.down();
    const tDown = now();
    await sleepUntil(tDown + b.blackoutMs);
    link.up();
    const tUp = now();
    driver.networkRegained();
    const complete = () => gapsAndRepeats(driver.visibleText(ref), WORDS).missing === 0;
    let resumed = true;
    try {
      await waitFor(
        async () => complete() && (done || (await driver.chatStatus(ref)) === "idle"),
        b.resumeAfterUpMs + WORDS * INTERVAL_MS,
        "J3 whole reply visible and the chat idle",
      );
    } catch (e) {
      resumed = false;
      failures.push(String(e.message));
    }
    const tComplete = now();
    off(); offS();
    const visible = gapsAndRepeats(driver.visibleText(ref), WORDS);
    if (visible.missing || visible.repeated) failures.push(`visible reply: ${visible.missing} missing, ${visible.repeated} repeated words`);
    const t = await driver.transcript(ref);
    const last = [...t].reverse().find((m) => m.role === "assistant");
    const settled = gapsAndRepeats(last?.text ?? "", WORDS);
    if (settled.missing || settled.repeated) failures.push(`transcript reply: ${settled.missing} missing, ${settled.repeated} repeated words`);
    return {
      failures,
      metrics: { downMs: tUp - tDown, liveDone: done, completeAfterUpMs: resumed ? tComplete - tUp : null, transportDropped: dropped, visible, settled },
    };
  },
};
