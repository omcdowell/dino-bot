// J16 (OV-A6): the socket dies while the link stays up (a NAT mapping expires, the daemon restarts,
// a proxy drops idle connections). Measures how long until the client is back and a new send is
// accepted, and what the reconnect costs on the wire.
import { numberedReply } from "../driver/interface.mjs";
import { netBytes } from "../agent/link.mjs";

export default {
  id: "J16",
  title: "socket reset with the link up -> back and a send accepted, bytes for the reconnect",
  gate: "release",
  profiles: ["bad3g"],
  async run({ driver, link, waitFor, now, sleepUntil }) {
    const failures = [];
    await driver.connect();
    const ref = await driver.createChat({ title: "J16", reply: numberedReply(5), intervalMs: 50 });
    await driver.openChat(ref);
    driver.compose(ref, "J16 before");
    await waitFor(() => driver.outbox().every((r) => r.state === "sent"), 20_000, "J16 first message sent");
    await waitFor(async () => (await driver.chatStatus(ref)) === "idle", 30_000, "J16 first reply done");
    await sleepUntil(now() + 1_000);

    let up = true;
    let tBack = null;
    const off = driver.onStatus((s) => {
      if (s === "down") up = false;
      else if (!up) { up = true; tBack ??= now(); }
    });
    const b0 = netBytes();
    const tReset = now();
    const killed = link.reset(process.env.SRV);
    if (killed < 1) failures.push(`ss -K killed ${killed} sockets: no reset happened`);
    const id = driver.compose(ref, "J16 after the reset");
    await waitFor(() => tBack !== null, 30_000, "J16 connection back");
    await waitFor(() => driver.outbox().find((r) => r.id === id)?.state === "sent", 30_000, "J16 send after reset");
    const sendAfterResetMs = Math.round(now() - tReset);
    const b1 = netBytes();
    off();
    return {
      failures,
      metrics: {
        killed,
        backAfterResetMs: Math.round(tBack - tReset),
        sendAfterResetMs,
        rx: b1.rx - b0.rx,
        tx: b1.tx - b0.tx,
      },
    };
  },
};
