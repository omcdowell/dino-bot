// J4: compose offline -> the outbox drains once on reconnect: every message reaches the chat exactly
// once and in order, even when an attempt made during the outage reaches the daemon late.
import { numberedReply } from "../driver/interface.mjs";

const N = 3;

export default {
  id: "J4",
  title: "compose offline -> the outbox drains once on reconnect",
  gate: "merge",
  profiles: ["bad3g"],
  async run({ driver, link, budgets, waitFor, now, sleepUntil, runId }) {
    const b = budgets.journeys.J4;
    const failures = [];
    await driver.connect();
    const ref = await driver.createChat({ title: "J4", reply: numberedReply(5), intervalMs: 20 });
    await driver.openChat(ref);
    let dones = 0;
    let dropped = false;
    const offS = driver.onStatus((s) => { if (s === "down") dropped = true; });
    const off = driver.onEvent(ref, (e) => { if (e.kind === "done") dones += 1; });
    link.down();
    const texts = Array.from({ length: N }, (_, i) => `J4 offline message ${i + 1} ${runId}`);
    for (const text of texts) driver.compose(ref, text);
    // Offline long enough that the socket is declared dead: the attempt stuck on the old socket may or
    // may not have reached the daemon, and the outbox resends it with the same id on the new one.
    await sleepUntil(now() + b.offlineMs);
    link.up();
    const tUp = now();
    driver.networkRegained();
    let t = [];
    const replies = () => t.filter((m) => m.role === "assistant" && /\bw4\b/.test(m.text)).length;
    try {
      await waitFor(
        async () => {
          if (!driver.outbox().every((r) => r.state === "sent")) return false;
          if ((await driver.chatStatus(ref)) !== "idle") return false;
          t = await driver.transcript(ref);
          return replies() >= N;
        },
        b.drainAfterUpMs,
        "J4 outbox drained, every reply done, chat idle",
      );
    } catch (e) {
      failures.push(`${e.message}; outbox ${JSON.stringify(driver.outbox())}, live done events ${dones}, replies ${replies()}`);
    }
    const drainMs = now() - tUp;
    off(); offS();
    t = await driver.transcript(ref);
    const users = t.filter((m) => m.role === "user").map((m) => m.text);
    for (const text of texts) {
      const k = users.filter((u) => u === text).length;
      if (k !== 1) failures.push(`"${text}" is in the chat ${k} times, not once`);
    }
    const order = texts.map((x) => users.indexOf(x));
    if (order.some((v, i) => i > 0 && v < order[i - 1])) failures.push(`messages out of order: ${JSON.stringify(users)}`);
    return { failures, metrics: { drainMs, liveDoneEvents: dones, transportDropped: dropped, attempts: driver.outbox().map((r) => r.attempts), users: users.length } };
  },
};
