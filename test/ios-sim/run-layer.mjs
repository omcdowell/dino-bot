#!/usr/bin/env node
// The iOS simulator layer, Mac side, after the app is built and installed (mac/run-on-mac.sh does
// both): a throwaway daemon, the link proxy, R1's journeys J2-J4 through the simulator driver, the
// release checks, then for every screen: screenshot, accessibility tree, OCR, the text-box check and
// the comparison with its baseline. Writes <out>/results.json and <out>/summary.txt; exit 1 on a
// failure.
//
// node test/ios-sim/run-layer.mjs --tree <paseo dir> --udid <sim> --app-id <bundle id> --scheme <scheme>
//   --out <dir> --baselines <dir> [--ocr <ocr binary>] [--update-baselines] [--only J2,J3,J4,steer-order,phone-store,mermaid,group-chat,usage-sheet-keyboard,home-sheets,chat-search-history,chat-search-drop,dictation-restart,group-dictation-restart]
//   [--port 6797] [--driver-port <the iOS XCTest driver's port>] [--maestro <maestro binary>] [--models <local speech models dir>]
//   [--driver xcuitest|maestro] [--runner-cache <dir for the unpacked XCTest runner>]
// --driver xcuitest (the default) runs the flows straight against Maestro's XCTest runner
// (lib/xcuitest-client.mjs, one runner for the run); maestro runs `maestro test` per flow.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync, copyFileSync, statSync } from "node:fs";
import { join, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { startDaemon, connectObserver, waitForAppSession } from "./lib/daemon.mjs";
import { clockEnv, setClock } from "./lib/daemon-clock.mjs";
import { startLinkProxy } from "./lib/link-proxy.mjs";
import { createMaestro, createSimctl, run } from "./lib/maestro.mjs";
import { createXcuitest } from "./lib/xcuitest-client.mjs";
import { createSimulatorDriver, simClock, chatUrl } from "./lib/simulator-driver.mjs";
import { compareScreens, DEFAULTS } from "./lib/compare.mjs";
import { checkText } from "./lib/text-check.mjs";
import { CHECKS } from "./checks.mjs";
import { seedGroupChat, groupUrl, homeUrl } from "./fixtures/group-chat.mjs";
import { seedChatSearch, botsHomeUrl } from "./fixtures/chat-search.mjs";
import { seedBotChat } from "./fixtures/bot-chat.mjs";
import j2 from "../lab/journeys/j2-send.mjs";
import j3 from "../lab/journeys/j3-blackout.mjs";
import j4 from "../lab/journeys/j4-outbox.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));

const { values: a } = parseArgs({
  options: {
    tree: { type: "string" },
    udid: { type: "string" },
    "app-id": { type: "string" },
    scheme: { type: "string", default: "dinobot" },
    out: { type: "string" },
    baselines: { type: "string" },
    ocr: { type: "string" },
    maestro: { type: "string", default: "maestro" },
    "update-baselines": { type: "boolean", default: false },
    only: { type: "string" },
    port: { type: "string", default: "6797" },
    "driver-port": { type: "string" },
    driver: { type: "string", default: "xcuitest" },
    "runner-cache": { type: "string" },
    models: { type: "string" },
  },
});
for (const k of ["tree", "udid", "app-id", "out", "baselines"]) if (!a[k]) { console.error(`--${k} is required`); process.exit(2); }
if (!["xcuitest", "maestro"].includes(a.driver)) { console.error(`--driver is xcuitest or maestro, not ${a.driver}`); process.exit(2); }
if (a.driver === "xcuitest" && !a["driver-port"]) { console.error("--driver xcuitest needs --driver-port"); process.exit(2); }

const out = resolve(a.out);
const shots = join(out, "screens");
mkdirSync(shots, { recursive: true });
const logLines = [];
const log = (s) => { const line = `${new Date().toISOString()} ${s}`; logLines.push(line); console.log(line); };
const only = a.only ? new Set(a.only.split(",")) : null;
const want = (id) => !only || only.has(id);

// Sim budgets: the journeys' assertions on what is shown are unchanged; the latency budgets are
// wide because Maestro takes seconds to type (the lab's client layer is the latency gate).
const BUDGETS = {
  journeys: {
    J2: { firstTokenMs: { lan: 120_000, bad3g: 120_000 }, doneAfterEngineMs: { lan: 120_000, bad3g: 120_000 } },
    J3: { blackoutMs: 10_000, resumeAfterUpMs: 45_000 },
    J4: { offlineMs: 12_000, drainAfterUpMs: 60_000 },
  },
};
const screensCfg = JSON.parse(readFileSync(join(HERE, "screens.json"), "utf8"));
const allow = JSON.parse(readFileSync(join(HERE, "text-allow.json"), "utf8"));

const results = { startedAt: new Date().toISOString(), journeys: [], checks: [], screens: [], errors: [] };
let daemon = null, proxy = null, observer = null, driver = null, maestro = null;
// The bots plugin's OptChat home (OPTCHAT_HOME), one per run, under a short /tmp folder: a chat's
// profile lock is a Unix socket in it (profiles/<bot>/...), and macOS caps a socket path at 103
// bytes. Under the run folder (results/<stamp>/work/...) the path was 123 bytes on the release gate
// and the bot chat failed to load. Every check that starts a bots daemon gets it, so none falls back
// to the Mac's own ~/.optchat. Removed when the run ends.
let optchatRoot = null;

async function main() {
  const workDir = join(out, "work");
  mkdirSync(workDir, { recursive: true });
  // The bots plugin (group chat) runs from the source tree next to paseo/ once its pnpm install is done;
  // its bots, groups and rooms are the fixture's, under the run folder.
  const botsPlugin = resolve(a.tree, "..", "plugins", "bots");
  // The chat-search checks use the same bots, an OptChat log and archived chats under the run folder.
  const withBots = (want("group-chat") || want("home-sheets") || want("codex-picker") || want("chat-search-history") || want("chat-search-drop") || want("group-dictation-restart") || want("composer-overlap")) && existsSync(join(botsPlugin, "node_modules"));
  const daemonHome = join(workDir, "daemon-home");
  const botsEnv = withBots ? seedGroupChat(join(workDir, "group-chat")) : {};
  if (withBots) {
    optchatRoot = mkdtempSync("/tmp/iosim-");
    botsEnv.OPTCHAT_HOME = join(optchatRoot, "optchat");
    mkdirSync(botsEnv.OPTCHAT_HOME, { recursive: true });
    log(`OPTCHAT_HOME ${botsEnv.OPTCHAT_HOME}`);
  }
  if (withBots && (want("chat-search-history") || want("chat-search-drop"))) {
    Object.assign(botsEnv, seedChatSearch({ dir: join(workDir, "chat-search"), daemonHome, botsRoot: botsEnv.PASEO_BOTS_ROOT, optchatHome: botsEnv.OPTCHAT_HOME }));
  }
  if (withBots && want("composer-overlap")) {
    Object.assign(botsEnv, seedBotChat({ dir: join(workDir, "bot-chat"), daemonHome, botsRoot: botsEnv.PASEO_BOTS_ROOT }));
  }
  // The daemon runs on a test clock from the start, at the real time until a check sets it
  // (useDaemonClock below), so no check restarts it for that.
  const clockFile = join(workDir, "daemon-clock");
  const daemonOpts = {
    tree: resolve(a.tree),
    home: daemonHome,
    port: Number(a.port),
    plugins: { "ios-sim-steer-fixture": join(HERE, "fixtures", "steer-order-plugin"), ...(withBots ? { bots: botsPlugin } : {}) },
    env: { ...botsEnv, ...clockEnv(clockFile) },
    log: join(out, "daemon.log"),
  };
  daemon = await startDaemon(daemonOpts);
  log(`daemon on 127.0.0.1:${daemon.port} (${daemon.serverId})`);
  proxy = await startLinkProxy({ targetPort: daemon.port });
  log(`link proxy on 127.0.0.1:${proxy.port}`);
  observer = await connectObserver({ tree: resolve(a.tree), url: daemon.url });
  const flowOpts = { udid: a.udid, appId: a["app-id"], flowsDir: join(HERE, "flows"), workDir: join(out, "maestro"), maestro: a.maestro, driverPort: a["driver-port"], log };
  maestro = a.driver === "xcuitest" ? createXcuitest({ ...flowOpts, runnerCache: a["runner-cache"] }) : createMaestro(flowOpts);
  log(`flows through ${a.driver === "xcuitest" ? `the XCTest driver on port ${a["driver-port"]}` : "the maestro CLI"}`);
  const simctl = createSimctl(a.udid);
  // A link opened from outside the app (simctl openurl, a cold start) raises iOS's "Open in ...?"
  // prompt; the open-link flow opens it and confirms the prompt when it shows.
  simctl.openUrl = async (url) => {
    const r = await maestro.flow("open-link", { URL: url });
    if (!r.ok) throw new Error(`opening ${url} failed (see the open-link log)`);
  };
  const cwd = join(workDir, "project");
  mkdirSync(cwd, { recursive: true });
  driver = createSimulatorDriver({ observer, maestro, simctl, link: proxy, scheme: a.scheme, appId: a["app-id"], serverId: daemon.serverId, proxyPort: proxy.port, cwd, log });
  const link = {
    down() { proxy.down(); driver.linkChanged("down"); log("link down"); },
    up() { proxy.up(); driver.linkChanged("up"); log("link up"); },
    /** Reset the app's open sockets (a hard drop; with down(), its reconnects are held). */
    cut() { proxy.cut(); log("link cut"); },
    get held() { return proxy.held; },
  };
  const clock = simClock();
  const waitFor = (c, t, w) => clock.waitFor(c, t, w, driver);
  const sleepUntil = (t) => clock.sleepUntil(t, driver);

  async function snap(name) {
    await maestro.idle();
    const screen = await driver.refreshScreen();
    const png = join(shots, `${name}.png`);
    await simctl.screenshot(png);
    writeFileSync(join(shots, `${name}.hierarchy.json`), JSON.stringify(screen.tree));
    let ocr = null;
    if (a.ocr) {
      const r = await run(a.ocr, [png], { timeoutMs: 60_000 });
      if (r.code === 0) { ocr = JSON.parse(r.out); writeFileSync(join(shots, `${name}.ocr.json`), r.out); }
      else log(`ocr ${name}: ${r.err.slice(-200)}`);
    }
    results.screens.push({ name, png: `screens/${name}.png` });
    log(`screen ${name}`);
    return { texts: screen.texts, ocr, tree: screen.tree };
  }

  // Cold start and pairing, then the home screen.
  await driver.connect();
  await snap("home");

  // A check that needs the daemon set up differently (dictation on) restarts it with extra variables:
  // same home, port and server id, so the app and the observer reconnect through the same link. The
  // next check gets the layer's own daemon back.
  let daemonEnv = null;
  async function restartDaemon(extra) {
    await daemon.stop();
    // The new daemon's lines start here: the app's hello after this byte is its reconnect.
    const logFrom = existsSync(daemonOpts.log) ? statSync(daemonOpts.log).size : 0;
    // Seen the drop first, so the wait below is for the reconnect, not the old socket.
    for (const t0 = Date.now(); observer.isConnected && Date.now() - t0 < 10_000; ) await new Promise((r) => setTimeout(r, 100));
    daemon = await startDaemon({ ...daemonOpts, env: { ...daemonOpts.env, ...(extra ?? {}) } });
    daemonEnv = extra;
    const t0 = Date.now();
    while (!observer.isConnected) {
      if (Date.now() - t0 > 60_000) throw new Error("the observer did not reconnect to the restarted daemon within 60 s");
      await new Promise((r) => setTimeout(r, 200));
    }
    // The observer is back; the next check also needs the app back (its hello to the new daemon).
    const app = await waitForAppSession(daemonOpts.log, logFrom);
    log(`daemon restarted${extra ? ` with ${Object.keys(extra).join(", ")}` : ""}; app ${app} reconnected`);
  }

  // A check whose screens show message times sets the daemon's wall time before each message
  // (lib/daemon-clock.mjs); after the check the daemon is back on the real time.
  let clockMoved = false;
  async function setDaemonClock(ms) {
    const r = await setClock(clockFile, ms ?? Date.now());
    clockMoved = ms != null;
    log(`daemon clock ${ms == null ? "back on the real time" : `at ${new Date(ms).toString()}`} (processes ${r.pids.join(", ")})`);
  }
  const useDaemonClock = async () => ({ set: (ms) => setDaemonClock(ms), reset: () => setDaemonClock(null) });

  const ctxBase = { driver, link, budgets: BUDGETS, waitFor, sleepUntil, now: clock.now, runId: "sim" };
  for (const [j, profile, screen] of [[j2, "lan", "j2-reply"], [j3, "bad3g", "j3-resumed"], [j4, "bad3g", "j4-drained"]]) {
    if (!want(j.id)) continue;
    log(`journey ${j.id}: ${j.title}`);
    const t0 = clock.now();
    let r;
    try {
      r = await j.run({ ...ctxBase, profile });
    } catch (e) {
      r = { failures: [`threw: ${e.message}`], metrics: {} };
    }
    await driver.stopPolling();
    try { await snap(screen); } catch (e) { r.failures.push(`screenshot: ${e.message}`); }
    await driver.close();
    if (!proxy.isUp) link.up();
    results.journeys.push({ id: j.id, ok: r.failures.length === 0, failures: r.failures, metrics: r.metrics, ms: Math.round(clock.now() - t0), screen });
    log(`journey ${j.id}: ${r.failures.length ? `FAIL ${r.failures.join("; ")}` : "ok"}`);
  }

  for (const c of CHECKS) {
    if (!want(c.id)) continue;
    log(`check ${c.id}: ${c.title}`);
    const t0 = clock.now();
    let r;
    try {
      r = await c.run({
        ...ctxBase,
        simctl,
        maestro,
        snap,
        observer,
        shotsDir: shots,
        restartDaemon,
        useDaemonClock,
        // The bots plugin gives the app a mobile home, so a chat's header is the back-to-home arrow;
        // without it, the menu icon.
        pluginHome: withBots,
        modelsDir: a.models ? resolve(a.models) : null,
        appId: a["app-id"],
        daemonHome: daemon.home,
        daemonLog: daemonOpts.log,
        // Written by run-on-mac.sh's log stream while the layer runs (absent when run by hand).
        deviceLog: join(out, "device.log"),
        botsHomeUrl: withBots ? botsHomeUrl({ scheme: a.scheme, serverId: daemon.serverId }) : null,
        groupUrl: withBots ? groupUrl({ scheme: a.scheme, serverId: daemon.serverId }) : null,
        homeUrl: withBots ? homeUrl({ scheme: a.scheme, serverId: daemon.serverId }) : null,
        hostSettingsUrl: `${a.scheme}://settings/hosts/${encodeURIComponent(daemon.serverId)}/host`,
        chatUrl: (ref) => chatUrl({ scheme: a.scheme, serverId: daemon.serverId, workspaceId: ref.workspaceId, agentId: ref.agentId }),
      });
    } catch (e) {
      r = { failures: [`threw: ${e.message}`], metrics: {}, screens: [] };
    }
    await driver.close();
    if (!proxy.isUp) link.up();
    if (daemonEnv) {
      try { await restartDaemon(null); } catch (e) { r.failures.push(`daemon restart: ${e.message}`); }
    }
    if (clockMoved) {
      try { await setDaemonClock(null); } catch (e) { r.failures.push(`daemon clock reset: ${e.message}`); }
    }
    results.checks.push({ id: c.id, ok: r.failures.length === 0, failures: r.failures, metrics: r.metrics, ms: Math.round(clock.now() - t0), screens: r.screens });
    log(`check ${c.id}: ${r.failures.length ? `FAIL ${r.failures.join("; ")}` : "ok"}`);
  }
}

function judgeScreens() {
  const base = resolve(a.baselines);
  mkdirSync(base, { recursive: true });
  for (const s of results.screens) {
    const png = join(out, s.png);
    const tree = join(shots, `${s.name}.hierarchy.json`);
    const ocrFile = join(shots, `${s.name}.ocr.json`);
    const tc = checkText({
      hierarchy: JSON.parse(readFileSync(tree, "utf8")),
      ocr: existsSync(ocrFile) ? JSON.parse(readFileSync(ocrFile, "utf8")) : undefined,
      allow,
    });
    s.text = { ok: tc.issues.length === 0, issues: tc.issues, waived: tc.waived, nodes: tc.nodes, ocrLines: tc.ocrLines };
    const b = join(base, `${s.name}.png`);
    const opts = { ...DEFAULTS, ...screensCfg.defaults, masks: [...(screensCfg.masks["*"] ?? []), ...(screensCfg.masks[s.name] ?? [])] };
    if (a["update-baselines"]) {
      copyFileSync(png, b);
      s.compare = { ok: true, baseline: "updated" };
    } else if (!existsSync(b)) {
      s.compare = { ok: true, baseline: "missing (run with --update-baselines to set it)" };
    } else {
      const r = compareScreens(readFileSync(b), readFileSync(png), opts);
      if (r.diffPng) writeFileSync(join(shots, `${s.name}.diff.png`), r.diffPng);
      s.compare = { ok: r.ok, reason: r.reason, changed: r.changed, ratio: r.ratio, ...(r.diffPng ? { diff: `screens/${s.name}.diff.png` } : {}) };
    }
  }
}

let code = 0;
try {
  await main();
} catch (e) {
  results.errors.push(String(e?.stack ?? e));
  log(`ERROR ${e?.message ?? e}`);
} finally {
  try { await driver?.close(); } catch {}
  try { await maestro?.close?.(); } catch {}
  try { await observer?.close(); } catch {}
  try { await proxy?.close(); } catch {}
  try { await daemon?.stop(); } catch {}
  if (optchatRoot) try { rmSync(optchatRoot, { recursive: true, force: true }); } catch {}
}
try { judgeScreens(); } catch (e) { results.errors.push(`screens: ${e.message}`); }

results.finishedAt = new Date().toISOString();
const fails = [
  ...results.journeys.filter((x) => !x.ok).map((x) => `${x.id}: ${x.failures[0]}`),
  ...results.checks.filter((x) => !x.ok).map((x) => `${x.id}: ${x.failures[0]}`),
  ...results.screens.filter((s) => s.compare && !s.compare.ok).map((s) => `screen ${s.name}: ${s.compare.reason}`),
  ...results.screens.filter((s) => s.text && !s.text.ok).map((s) => `text ${s.name}: ${s.text.issues.map((i) => `${i.kind} "${i.text.slice(0, 40)}"`).join(", ")}`),
  ...results.errors.map((e) => `error: ${e.split("\n")[0]}`),
];
results.ok = fails.length === 0;
const counts = {
  journeys: `${results.journeys.filter((x) => x.ok).length}/${results.journeys.length}`,
  checks: `${results.checks.filter((x) => x.ok).length}/${results.checks.length}`,
  screens: `${results.screens.filter((s) => s.compare?.ok).length}/${results.screens.length}`,
  text: `${results.screens.filter((s) => s.text?.ok).length}/${results.screens.length}`,
};
results.counts = counts;
const summary = results.ok
  ? `ios-sim ok: journeys ${counts.journeys}, checks ${counts.checks}, screens ${counts.screens}, text ${counts.text}`
  : `ios-sim FAILED (${fails.length}): ${fails.slice(0, 3).join(" | ")}${fails.length > 3 ? " | ..." : ""}`;
writeFileSync(join(out, "results.json"), `${JSON.stringify(results, null, 2)}\n`);
writeFileSync(join(out, "summary.txt"), `${summary}\n${fails.map((f) => `  ${f}`).join("\n")}\n`);
writeFileSync(join(out, "layer.log"), `${logLines.join("\n")}\n`);
console.log(summary);
code = results.ok ? 0 : 1;
process.exit(code);
