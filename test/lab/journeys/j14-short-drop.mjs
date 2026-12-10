// J14 (R11, the 3.3 s stall): a short drop that the old socket survives, with a send queued during
// it (so the uplink is in TCP retransmit backoff when the network comes back) while a stream runs.
import { numberedReply } from "../driver/interface.mjs";

const SHORT_DOWN_MS = Number(process.env.J14_DOWN_MS ?? 4_000);

export default {
  id: "J14",
  title: "short drop with a send queued in it, stream running -> the send lands without the verify stall",
  gate: "release",
  profiles: ["bad3g", "loss5"],
  async run({ driver, link, waitFor, now, sleepUntil }) {
    const failures = [];
    await driver.connect();
    const ref = await driver.createChat({ title: "J14", reply: numberedReply(300), intervalMs: 100 });
    await driver.openChat(ref);
    let first = null;
    let drops = 0;
    const offS = driver.onStatus((s) => { if (s === "down") drops += 1; });
    const off = driver.onEvent(ref, (e) => { if (e.kind === "delta" && first === null) first = e.at; });
    driver.compose(ref, "J14 stream");
    await waitFor(() => first !== null, 20_000, "J14 first token");
    await waitFor(() => driver.outbox().every((r) => r.state === "sent"), 20_000, "J14 first message sent");
    await sleepUntil(first + 3_000);
    link.down();
    await sleepUntil(now() + 500);
    const id = driver.compose(ref, "J14 sent during the drop");
    await sleepUntil(now() + SHORT_DOWN_MS - 500);
    link.up();
    const tUp = now();
    driver.networkRegained();
    await waitFor(() => driver.outbox().find((r) => r.id === id)?.state === "sent", 30_000, "J14 send after up");
    const sendAfterUpMs = Math.round(now() - tUp);
    off(); offS();
    return { failures, metrics: { sendAfterUpMs, transportDrops: drops } };
  },
};
