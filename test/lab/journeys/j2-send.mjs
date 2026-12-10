// J2: send a message -> the first token and the end of the reply arrive within budget, intact.
import { numberedReply, gapsAndRepeats } from "../driver/interface.mjs";

const WORDS = 40;
const INTERVAL_MS = 25; // the mock engine takes WORDS * INTERVAL_MS = 1 s

export default {
  id: "J2",
  title: "send -> first token and done within budget",
  gate: "merge",
  profiles: ["lan", "bad3g"],
  async run({ driver, profile, budgets, waitFor, now }) {
    const b = budgets.journeys.J2;
    const failures = [];
    await driver.connect();
    const ref = await driver.createChat({ title: "J2", reply: numberedReply(WORDS), intervalMs: INTERVAL_MS });
    await driver.openChat(ref);
    let tFirst = null;
    let tDone = null;
    const off = driver.onEvent(ref, (e) => {
      if (e.kind === "delta" && tFirst === null) tFirst = e.at;
      if (e.kind === "done" && tFirst !== null && tDone === null) tDone = e.at;
    });
    const t0 = now();
    driver.compose(ref, "J2 probe");
    const engineMs = WORDS * INTERVAL_MS;
    await waitFor(() => tDone !== null, engineMs + b.doneAfterEngineMs[profile] + 10_000, "J2 reply done");
    off();
    const firstTokenMs = tFirst - t0;
    const doneMs = tDone - t0;
    if (firstTokenMs > b.firstTokenMs[profile]) failures.push(`first token ${Math.round(firstTokenMs)} ms > ${b.firstTokenMs[profile]} ms`);
    if (doneMs > engineMs + b.doneAfterEngineMs[profile]) failures.push(`done ${Math.round(doneMs)} ms > engine ${engineMs} + ${b.doneAfterEngineMs[profile]} ms`);
    const seen = gapsAndRepeats(driver.visibleText(ref), WORDS);
    if (seen.missing || seen.repeated) failures.push(`visible reply: ${seen.missing} missing, ${seen.repeated} repeated words`);
    const t = await driver.transcript(ref);
    const users = t.filter((m) => m.role === "user" && m.text === "J2 probe").length;
    if (users !== 1) failures.push(`the message is in the transcript ${users} times, not once`);
    return { failures, metrics: { firstTokenMs, doneMs, engineMs } };
  },
};
