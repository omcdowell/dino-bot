// J13 (R11, the 3.3 s stall): a 10 s blackout mid-stream, then the OS reports the network back.
// Measures how long a message sent at that moment takes to be accepted by the daemon.
import { numberedReply } from "../driver/interface.mjs";

const DOWN_MS = 10_000;

export default {
  id: "J13",
  title: "network back after a blackout mid-stream -> a send goes through without the verify stall",
  gate: "release",
  profiles: ["bad3g", "loss5"],
  async run({ driver, link, waitFor, now, sleepUntil }) {
    const failures = [];
    await driver.connect();
    const ref = await driver.createChat({ title: "J13", reply: numberedReply(300), intervalMs: 100 });
    await driver.openChat(ref);
    let first = null;
    let drops = 0;
    const offS = driver.onStatus((s) => { if (s === "down") drops += 1; });
    const off = driver.onEvent(ref, (e) => { if (e.kind === "delta" && first === null) first = e.at; });
    driver.compose(ref, "J13 stream");
    await waitFor(() => first !== null, 20_000, "J13 first token");
    await waitFor(() => driver.outbox().every((r) => r.state === "sent"), 20_000, "J13 first message sent");
    await sleepUntil(first + 3_000);
    link.down();
    await sleepUntil(now() + DOWN_MS);
    link.up();
    const tUp = now();
    driver.networkRegained();
    const id = driver.compose(ref, "J13 after the blackout");
    await waitFor(() => driver.outbox().find((r) => r.id === id)?.state === "sent", 30_000, "J13 send after up");
    const sendAfterUpMs = Math.round(now() - tUp);
    off(); offS();
    return { failures, metrics: { sendAfterUpMs, transportDrops: drops } };
  },
};
