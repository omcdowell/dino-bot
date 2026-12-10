// Runs inside the lab's client container (see lab.mjs). Prints one JSON line on stdout.
//   node run.mjs journey <file> <profile>
//   node run.mjs bench connect|stream <profile>
import { pathToFileURL } from "node:url";
import { join } from "node:path";
import { readFileSync } from "node:fs";
import { createClientDriver, readDaemonKey } from "../driver/client-driver.mjs";
import { tcLink, netBytes } from "./link.mjs";

const [mode, what, profile] = process.argv.slice(2);
const LAB = join(import.meta.dirname, "..");
const budgets = JSON.parse(readFileSync(join(LAB, "budgets.json"), "utf8"));
const env = process.env;
const now = () => performance.now();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const out = (o) => process.stdout.write(JSON.stringify({ mode, what, profile, ...o }) + "\n");

// cond may be async (e.g. asks the daemon); it is polled until true.
async function waitFor(cond, timeoutMs, what) {
  const t0 = now();
  while (!(await cond())) {
    if (now() - t0 > timeoutMs) throw new Error(`timed out after ${timeoutMs} ms waiting for: ${what}`);
    await sleep(50);
  }
}
async function sleepUntil(t) {
  const d = t - now();
  if (d > 0) await sleep(d);
}

const driver = await createClientDriver({
  tree: env.TREE,
  url: `ws://${env.SRV}:${env.PORT}/ws`,
  password: env.PASSWORD,
  daemonPublicKeyB64: readDaemonKey(env.DAEMON_KEY_FILE),
});

try {
  if (mode === "journey") {
    const j = (await import(pathToFileURL(join(LAB, "journeys", what)).href)).default;
    const t0 = now();
    const r = await j.run({ driver, link: tcLink(env.NETEM), profile, budgets, waitFor, sleepUntil, now, runId: env.RUN_ID ?? "0" });
    await driver.close();
    out({ id: j.id, ok: r.failures.length === 0, failures: r.failures, metrics: r.metrics, ms: Math.round(now() - t0) });
  } else if (mode === "bench" && what === "connect") {
    const b0 = netBytes();
    const t0 = now();
    await driver.connect();
    const connectMs = now() - t0;
    const b1 = netBytes();
    await driver.close();
    out({ ok: true, connectMs, rx: b1.rx - b0.rx, tx: b1.tx - b0.tx });
  } else if (mode === "bench" && what === "stream") {
    await driver.connect();
    const ref = await driver.createChat({ title: "bench stream", reply: null, model: "ten-second-stream" });
    await driver.openChat(ref);
    await sleep(500);
    let tTok = null, tDone = null, deltas = 0;
    const off = driver.onEvent(ref, (e) => {
      if (e.kind === "delta") { deltas += 1; if (tTok === null) tTok = e.at; }
      if (e.kind === "done" && tTok !== null && tDone === null) tDone = e.at;
    });
    const b0 = netBytes();
    const t0 = now();
    driver.compose(ref, "Stream probe");
    await waitFor(() => tDone !== null, 120_000, "stream done");
    const b1 = netBytes();
    off();
    await driver.close();
    out({ ok: true, firstDeltaMs: tTok - t0, doneMs: tDone - t0, deltaEvents: deltas, rx: b1.rx - b0.rx, tx: b1.tx - b0.tx });
  } else {
    throw new Error(`unknown: ${mode} ${what}`);
  }
  process.exit(0);
} catch (e) {
  out({ ok: false, error: String(e?.stack ?? e) });
  process.exit(1);
}
