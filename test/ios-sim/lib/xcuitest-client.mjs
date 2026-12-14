// The flows of test/ios-sim/flows run straight against Maestro's own XCTest driver (the
// maestro-driver-iosUITests runner inside the Maestro install), without a `maestro` process per
// step. Each `maestro test` spent seconds starting a JVM and the runner; this keeps one runner per
// simulator for the whole run and speaks its HTTP API (127.0.0.1:<driver port>).
//
// The commands do what Maestro 2.13.0 does, step for step, so every flow passes and fails on the
// same screens: the same element lookup (lib/hierarchy.mjs), the same timeouts (17 s lookups, 7 s
// optional ones and `when` conditions, both counted from the last screen-changing command), the same
// settle waits (driver screen-static check, then hierarchy comparison), the same tap point, the same
// launchApp clearState (terminate, reinstall, permissions, launch). Sources: maestro Orchestra.kt,
// Maestro.kt, IOSDriver.kt, ScreenshotUtils.kt, LocalSimulatorUtils.kt, XCTestDriverClient.kt.
// What is left out only ever fed Maestro's logs (the screenshots around a tap) or targets other
// platforms. No retries: a command that fails fails its flow, as under Maestro.
//
// The interface is lib/maestro.mjs's createMaestro: flow(name, env) -> { ok, out }, hierarchy(),
// idle(), busy, one queue. A flow's out has Maestro's step lines ("Tap on id: x... COMPLETED"):
// checks read them. IOS_SIM_DRIVER=maestro runs the Maestro CLI instead (lib/maestro.mjs).
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, mkdtempSync, rmSync, writeFileSync, createWriteStream } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { run } from "./maestro.mjs";
import { parseFlow } from "./flow-yaml.mjs";
import { decodePng } from "./png.mjs";
import { axToTree, boundsOf, center, findDeepest, refreshElement, sameTree, screenTree, selectorOf, idMatchesNode, maestroRegex, textMatchesNode, aggregate } from "./hierarchy.mjs";

// Orchestra / Maestro / IOSDriver constants (2.13.0).
const LOOKUP_TIMEOUT_MS = 17_000;
const OPTIONAL_LOOKUP_TIMEOUT_MS = 7_000;
const SCREEN_SETTLE_TIMEOUT_MS = 3_000;
const ANIMATION_TIMEOUT_MS = 15_000;
const SCREENSHOT_DIFF_THRESHOLD = 0.005; // percent, as ImageComparison.differencePercent
const ELEMENT_STABILITY_TIMEOUT_MS = 3_000;
const ELEMENT_STABILITY_POLL_INTERVAL_MS = 100;
const MAX_ERASE_CHARACTERS = 50;
const RUNNER_STARTUP_TIMEOUT_MS = 120_000;
// LocalSimulatorUtils: the applesimutils permissions "all: allow" sets, and simctl's.
const APPLESIMUTILS_ALLOW = "calendar=YES,camera=YES,contacts=YES,faceid=YES,homekit=YES,medialibrary=YES,microphone=YES,motion=YES,photos=YES,reminders=YES,siri=YES,speech=YES,userTracking=YES";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

class FlowError extends Error {}
class TransportError extends Error {}

/** ImageComparison.differencePercent: mean |dR|+|dG|+|dB| over all pixels, in percent. */
export function differencePercent(a, b) {
  if (a.width !== b.width || a.height !== b.height) return null;
  const da = a.data, db = b.data;
  let sum = 0;
  for (let i = 0; i < da.length; i += 4) {
    sum += Math.abs(da[i] - db[i]) + Math.abs(da[i + 1] - db[i + 1]) + Math.abs(da[i + 2] - db[i + 2]);
  }
  return (100 * sum) / (3 * 255 * a.width * a.height);
}

/** "50%,25%" or "120,300" -> [x, y] whole numbers (NumericFields.parsePoint). */
export function parsePoint(raw) {
  const c = String(raw).replace(/%/g, "").split(",").map((v) => {
    const t = v.trim();
    if (!/^[+-]?\d+$/.test(t)) throw new FlowError(`Invalid point value "${raw}": expected two whole-number coordinates like "x,y" or "x%,y%".`);
    return Number(t);
  });
  if (c.length < 2) throw new FlowError(`Invalid point value "${raw}"`);
  return [c[0], c[1]];
}

function sha256File(file) {
  return new Promise((resolve, reject) => {
    const h = createHash("sha256");
    createReadStream(file).on("data", (d) => h.update(d)).on("error", reject).on("end", () => resolve(h.digest("hex")));
  });
}

/** Maestro's runner build products (the simulator xctestrun and its two apps), unpacked once per
 * driver jar into <cacheDir>/<jar sha256>/: what Maestro unpacks to a temp folder on every run. */
export async function prepareRunner({ jar, cacheDir }) {
  if (!existsSync(jar)) throw new Error(`Maestro's iOS driver jar not found: ${jar}`);
  const sha = await sha256File(jar);
  const dir = join(cacheDir, sha);
  const sim = join(dir, "driver-iPhoneSimulator");
  const find = () => readdirSync(sim).find((f) => f.endsWith(".xctestrun"));
  if (existsSync(join(dir, ".complete"))) return join(sim, find());
  mkdirSync(cacheDir, { recursive: true });
  const tmp = `${dir}.tmp-${process.pid}`;
  rmSync(tmp, { recursive: true, force: true });
  mkdirSync(tmp, { recursive: true });
  let r = await run("unzip", ["-q", "-o", jar, "driver-iPhoneSimulator/*", "-d", tmp], { timeoutMs: 120_000 });
  if (r.code !== 0) throw new Error(`unzip ${jar} failed: ${r.err}`);
  const debugDir = join(tmp, "driver-iPhoneSimulator", "Debug-iphonesimulator");
  for (const z of readdirSync(debugDir).filter((f) => f.endsWith(".zip"))) {
    r = await run("unzip", ["-q", "-o", join(debugDir, z), "-d", debugDir], { timeoutMs: 120_000 });
    if (r.code !== 0) throw new Error(`unzip ${z} failed: ${r.err}`);
    rmSync(join(debugDir, z));
  }
  writeFileSync(join(tmp, ".complete"), `${sha}\n`);
  try {
    renameSync(tmp, dir);
  } catch {
    // Another slot unpacked the same jar first: use its copy.
    rmSync(tmp, { recursive: true, force: true });
  }
  return join(sim, find());
}

/** Where a Maestro install keeps the driver jar: <maestro>/bin/maestro -> <maestro>/lib/. */
export function driverJarFor(maestroBin) {
  const candidates = [];
  if (maestroBin && maestroBin.includes("/")) candidates.push(join(dirname(maestroBin), "..", "lib", "maestro-ios-driver.jar"));
  candidates.push(join(homedir(), ".maestro", "maestro", "lib", "maestro-ios-driver.jar"));
  return candidates.find((c) => existsSync(c)) ?? candidates[0];
}

/**
 * @param {{ udid: string, appId: string, flowsDir: string, workDir: string, driverPort: number|string,
 *   maestro?: string, runnerCache?: string, applesimutils?: string, log?: (s: string) => void }} o
 */
export function createXcuitest(o) {
  const log = o.log ?? (() => {});
  const port = Number(o.driverPort);
  if (!port) throw new Error("the XCTest driver needs a port (--driver-port)");
  const base = `http://127.0.0.1:${port}`;
  const applesimutils = o.applesimutils ?? join(homedir(), ".maestro", "deps", "applesimutils");
  let chain = Promise.resolve();
  let pending = 0;
  let n = 0;
  let runner = null; // { child, logFile }
  let runnerStarts = 0;
  let device = null; // deviceInfo, fixed for a simulator
  mkdirSync(o.workDir, { recursive: true });

  function enqueue(fn) {
    pending += 1;
    const p = chain.then(fn).finally(() => { pending -= 1; });
    chain = p.catch(() => {});
    return p;
  }

  // ---- HTTP to the runner -------------------------------------------------------------------
  async function http(path, body, { timeoutMs = 200_000, raw = false } = {}) {
    let res;
    try {
      res = await fetch(`${base}/${path}`, {
        method: body === undefined ? "GET" : "POST",
        headers: body === undefined ? undefined : { "Content-Type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (e) {
      throw new TransportError(`XCTest driver unreachable (${path}): ${e.cause?.code ?? e.message}`);
    }
    const buf = Buffer.from(await res.arrayBuffer());
    if (!res.ok) throw new FlowError(`Request for ${path} failed, code: ${res.status}, body: ${buf.toString("utf8").slice(0, 400)}`);
    if (raw) return buf;
    const text = buf.toString("utf8");
    return text ? JSON.parse(text) : {};
  }

  async function alive() {
    try {
      const r = await fetch(`${base}/status`, { signal: AbortSignal.timeout(1_000) });
      return r.ok;
    } catch {
      return false;
    }
  }

  /** The runner up and answering on our port: started (xcodebuild test-without-building, as
   * Maestro's LocalXCTestInstaller) when nothing answers. One runner per simulator for the run. */
  async function ensureRunner() {
    if (await alive()) return;
    if (runner) stopRunner();
    const jar = o.runnerJar ?? driverJarFor(o.maestro);
    const xctestrun = await prepareRunner({ jar, cacheDir: o.runnerCache ?? join(homedir(), ".cache", "ios-sim-xctest-runner") });
    runnerStarts += 1;
    const logFile = join(o.workDir, `xctest-runner-${runnerStarts}.log`);
    // xcodebuild's own result bundle and logs: scratch, not results (they would be copied home).
    const derived = mkdtempSync(join(tmpdir(), "ios-sim-xctest-"));
    const out = createWriteStream(logFile);
    const t0 = Date.now();
    const child = spawn("xcodebuild", ["test-without-building", "-xctestrun", xctestrun, "-destination", `id=${o.udid}`, "-derivedDataPath", derived], {
      env: { ...process.env, TEST_RUNNER_PORT: String(port) },
      stdio: ["ignore", "pipe", "pipe"],
    });
    child.stdout.pipe(out);
    child.stderr.pipe(out);
    let exited = null;
    child.on("exit", (code, sig) => { exited = sig ?? code; });
    child.on("error", (e) => { exited = String(e); });
    runner = { child, logFile, derived };
    while (Date.now() - t0 < RUNNER_STARTUP_TIMEOUT_MS) {
      if (await alive()) {
        log(`xctest runner on port ${port} ready in ${Date.now() - t0} ms (start ${runnerStarts})`);
        return;
      }
      if (exited !== null) break;
      await sleep(500);
    }
    stopRunner();
    throw new TransportError(`XCTest runner did not start on port ${port} (${exited !== null ? `xcodebuild exited ${exited}` : "timed out"}; see ${logFile})`);
  }

  function stopRunner() {
    if (runner?.child && runner.child.exitCode === null) runner.child.kill("SIGTERM");
    if (runner?.derived) {
      const d = runner.derived;
      // after xcodebuild has gone (it writes there until it exits)
      if (runner.child.exitCode !== null) rmSync(d, { recursive: true, force: true });
      else runner.child.once("exit", () => rmSync(d, { recursive: true, force: true }));
    }
    runner = null;
  }

  async function deviceInfo() {
    if (!device) device = await http("deviceInfo", {});
    return device;
  }

  async function rawTree() {
    const r = await http("viewHierarchy", { appIds: [], excludeKeyboardElements: false });
    return axToTree(r.axElement);
  }

  /** ViewHierarchy.from: deviceInfo + the tree, off-screen elements dropped. */
  async function viewHierarchy() {
    const d = await deviceInfo();
    return screenTree(await rawTree(), d);
  }

  async function screenshot() {
    return http("screenshot?compressed=false", undefined, { raw: true });
  }

  // ---- one flow -----------------------------------------------------------------------------
  async function runFlow(name, env, { timeoutMs }) {
    const deadline = Date.now() + timeoutMs;
    const id = String(++n).padStart(3, "0");
    const debugDir = join(o.workDir, `flow-${id}-${name}`);
    mkdirSync(debugDir, { recursive: true });
    const lines = [];
    const t0 = Date.now();
    let lastInteraction = Date.now();
    let recentScroll = false;

    const check = () => { if (Date.now() > deadline) throw new FlowError(`flow ${name} timed out after ${timeoutMs} ms`); };
    const adjusted = (t) => Math.max(0, t - (Date.now() - lastInteraction));
    const pause = async (ms) => { check(); await sleep(ms); };

    async function vh() { check(); return viewHierarchy(); }

    /** Maestro.findElementWithTimeout: hierarchy after hierarchy until the selector hits. */
    async function findElement(sel, timeout) {
      const end = Date.now() + timeout;
      do {
        const tree = await vh();
        const el = findDeepest(tree, sel.matches);
        if (el) return { el, tree };
      } while (Date.now() < end);
      return null;
    }

    /** IOSDriver.waitForAppToSettle: the driver's screen-static check for up to 3 s; if the screen
     * kept moving, ScreenshotUtils.waitForAppToSettle (hierarchy until two in a row agree). */
    async function settle(initial, timeoutMs) {
      const end = Date.now() + SCREEN_SETTLE_TIMEOUT_MS;
      let isStatic = false;
      do {
        check();
        try {
          if ((await http("isScreenStatic")).isScreenStatic) { isStatic = true; break; }
        } catch (e) {
          if (e instanceof TransportError) throw e;
          // retryUntilTrue swallows a failed check
        }
      } while (Date.now() < end);
      if (isStatic) return null;
      let latest = initial ?? await vh();
      if (timeoutMs != null) {
        const until = Date.now() + timeoutMs;
        do {
          const after = await vh();
          if (sameTree(latest, after) && latest.attributes?.["is-loading"] !== "true") return after;
          latest = after;
        } while (Date.now() < until);
      } else {
        for (let k = 0; k < 10; k++) {
          const after = await vh();
          if (sameTree(latest, after) && latest.attributes?.["is-loading"] !== "true") return after;
          latest = after;
          await pause(200);
        }
      }
      return latest;
    }

    /** Maestro.performTap -> screenshotBasedTap with one try: tap, then settle. (Maestro's
     * screenshots before and after only decide what it logs when retryIfNoChange is off.) */
    async function performTap(x, y, wts) {
      recentScroll = false;
      check();
      await http("touch", { x, y, duration: null });
      await settle(null, wts);
    }

    /** IOSDriver.swipe: clamp to the screen, settle, swipe (swipeV2). */
    async function driverSwipe(start, end, durationMs) {
      const d = await deviceInfo();
      const clamp = (p) => ({ x: Math.min(Math.max(p.x, 0), d.widthPoints), y: Math.min(Math.max(p.y, 0), d.heightPoints) });
      const s = clamp(start), e = clamp(end);
      await settle(null, null);
      check();
      await http("swipeV2", { startX: s.x, startY: s.y, endX: e.x, endY: e.y, duration: durationMs / 1000, appIds: [] });
    }

    async function refreshElementUntilStable(el, initial) {
      let lastTree = initial;
      let lastEl = null;
      const deadlineStable = Date.now() + ELEMENT_STABILITY_TIMEOUT_MS;
      while (Date.now() < deadlineStable) {
        let fresh;
        try {
          fresh = await vh();
        } catch (e) {
          if (e instanceof TransportError || e instanceof FlowError && /timed out/.test(e.message)) throw e;
          await pause(ELEMENT_STABILITY_POLL_INTERVAL_MS);
          continue;
        }
        const freshEl = refreshElement(fresh, el);
        const fb = freshEl && boundsOf(freshEl);
        if (freshEl && fb) {
          const lb = lastEl && boundsOf(lastEl);
          if (lb && fb.x === lb.x && fb.y === lb.y && fb.width === lb.width && fb.height === lb.height) return { tree: fresh, el: freshEl };
          lastTree = fresh;
          lastEl = freshEl;
        }
        await pause(ELEMENT_STABILITY_POLL_INTERVAL_MS);
      }
      return { tree: lastTree, el: lastEl };
    }

    async function tapOn(arg) {
      if (arg && typeof arg === "object" && arg.point != null) {
        const p = String(arg.point);
        const wts = arg.waitToSettleTimeoutMs != null ? Number(arg.waitToSettleTimeoutMs) : null;
        if (p.includes("%")) {
          const [px, py] = parsePoint(p);
          if (px < 0 || px > 100 || py < 0 || py > 100) throw new FlowError(`Invalid point: ${p}`);
          const d = await deviceInfo();
          await performTap(Math.trunc((d.widthPoints * px) / 100), Math.trunc((d.heightPoints * py) / 100), wts);
        } else {
          const [x, y] = parsePoint(p);
          if (x < 0 || y < 0) throw new FlowError(`Invalid point: ${p}. Coordinates must not be negative.`);
          await performTap(x, y, wts);
        }
        return { mutating: true, label: `Tap on point (${p})` };
      }
      const sel = selectorOf(arg);
      const wts = arg && typeof arg === "object" && arg.waitToSettleTimeoutMs != null ? Number(arg.waitToSettleTimeoutMs) : null;
      const label = `Tap on ${sel.optional ? "(Optional) " : ""}${sel.short}`;
      const found = await findElement(sel, adjusted(sel.optional ? OPTIONAL_LOOKUP_TIMEOUT_MS : LOOKUP_TIMEOUT_MS));
      if (!found) {
        if (sel.optional) return { warned: true, label, message: `Element not found: ${sel.description}` };
        throw new FlowError(`Element not found: ${sel.description}`);
      }
      // Maestro.tap(element, initialHierarchy)
      const settled = await settle(found.tree, wts);
      let target;
      if (settled == null && recentScroll) {
        target = (await refreshElementUntilStable(found.el, found.tree)).el;
      } else {
        target = refreshElement(settled ?? found.tree, found.el);
      }
      const c = center(boundsOf(target ?? found.el));
      await performTap(c.x, c.y, wts);
      return { mutating: true, label };
    }

    /** extendedWaitUntil / runFlow when: visible = found within the timeout; notVisible = gone
     * (a 500 ms lookup that misses) within it. */
    async function visible(selRaw, timeout) {
      return Boolean(await findElement(selectorOf(selRaw), adjusted(timeout)));
    }
    async function notVisible(selRaw, timeout) {
      const sel = selectorOf(selRaw);
      const end = Date.now() + adjusted(timeout);
      do {
        if (!(await findElement(sel, 500))) return true;
      } while (Date.now() < end);
      return false;
    }

    function describeCondition(c) {
      if (c.visible != null) return `${selectorOf(c.visible).short} is visible`;
      if (c.notVisible != null) return `${selectorOf(c.notVisible).short} is not visible`;
      return JSON.stringify(c);
    }

    async function evaluate(cond, timeout) {
      for (const k of Object.keys(cond ?? {})) if (!["visible", "notVisible"].includes(k)) throw new FlowError(`unsupported condition ${k}`);
      if (cond.visible != null && !(await visible(cond.visible, timeout))) return false;
      if (cond.notVisible != null && !(await notVisible(cond.notVisible, timeout))) return false;
      return true;
    }

    async function hideKeyboard() {
      recentScroll = true;
      const d = await deviceInfo();
      const w = d.widthPoints, h = d.heightPoints;
      const pct = (f, total) => Math.trunc(f * total);
      // dismissKeyboardIntroduction (the raw tree, as IOSDriver.contentDescriptor)
      const intro = maestroRegex("Speed up your typing by sliding your finger across the letters to compose a word.*");
      const pollRaw = async (pred) => {
        const end = Date.now() + 2_000;
        do {
          check();
          const hit = aggregate(await rawTree()).find(pred);
          if (hit) return hit.attributes?.bounds != null ? hit : null;
        } while (Date.now() < end);
        return null;
      };
      const introEl = await pollRaw((nd) => textMatchesNode(intro, nd));
      if (introEl) {
        const ic = center(boundsOf(introEl));
        if (ic.y >= Math.trunc(h / 2) && ic.y <= h) {
          const cont = maestroRegex("Continue");
          const contEl = await pollRaw((nd) => textMatchesNode(cont, nd) && nd.attributes?.bounds != null && center(boundsOf(nd)).y > ic.y);
          if (contEl && center(boundsOf(contEl)).y > ic.y) {
            const cc = center(boundsOf(contEl));
            await http("touch", { x: cc.x, y: cc.y, duration: null });
          }
        }
      }
      const del = maestroRegex("delete");
      const hidden = async () => !(await pollRaw((nd) => idMatchesNode(del, nd)));
      if (!(await hidden())) {
        await driverSwipe({ x: pct(0.5, w), y: pct(0.5, h) }, { x: pct(0.5, w), y: pct(0.47, h) }, 50);
        if (!(await hidden())) {
          await driverSwipe({ x: pct(0.5, w), y: pct(0.5, h) }, { x: pct(0.47, w), y: pct(0.5, h) }, 50);
          await settle(null, null);
        }
      }
      check();
      const kb = await http("keyboard", { appIds: [o.appId] });
      if (kb.isKeyboardVisible) throw new FlowError("Couldn't hide the keyboard. This can happen if the app uses a custom input or doesn't expose a standard dismiss action.");
    }

    async function simctl(args, what, { mustPass = true } = {}) {
      check();
      const r = await run("xcrun", ["simctl", ...args], { timeoutMs: 180_000 });
      if (mustPass && r.code !== 0) throw new FlowError(`${what} failed: ${(r.err || r.out).trim().slice(-400)}`);
      return r;
    }

    /** launchApp (clearState): LocalSimulatorUtils.clearAppState, setPermissions all=allow,
     * stop through the driver, simctl launch. */
    async function launchApp(arg) {
      const a = arg && typeof arg === "object" ? arg : {};
      for (const k of Object.keys(a)) if (!["clearState"].includes(k)) throw new FlowError(`unsupported launchApp field ${k}`);
      const appId = o.appId;
      if (a.clearState === true) {
        await simctl(["terminate", o.udid, appId], "terminate", { mustPass: false });
        // ensureStopped: up to 10 s, 1 s apart
        const end = Date.now() + 10_000;
        let stopped = false;
        do {
          const r = await simctl(["spawn", o.udid, "launchctl", "list"], "launchctl list", { mustPass: false });
          if (!r.out.includes(appId)) { stopped = true; break; }
          await pause(1_000);
        } while (Date.now() < end);
        if (!stopped) throw new FlowError(`App ${appId} did not stop in time`);
        // reinstallApp: copy the installed bundle aside, uninstall, install the copy
        const container = (await simctl(["get_app_container", o.udid, appId], `get_app_container ${appId}`)).out.trim();
        if (!container || !existsSync(container)) throw new FlowError(`Could not find app binary for bundle ${appId} at ${container}`);
        const tmp = join(o.workDir, `reinstall-${Date.now()}`);
        mkdirSync(tmp, { recursive: true });
        const copy = join(tmp, `${appId}-${Date.now()}.app`);
        try {
          const cp = await run("cp", ["-R", container, copy], { timeoutMs: 180_000 });
          if (cp.code !== 0) throw new FlowError(`copying ${container} failed: ${cp.err}`);
          await simctl(["uninstall", o.udid, appId], "uninstall");
          await simctl(["install", o.udid, copy], "install");
        } finally {
          rmSync(tmp, { recursive: true, force: true });
        }
      }
      // setPermissions { all: allow }: applesimutils (best effort), simctl location, the driver's notifications
      check();
      let r = await run(applesimutils, ["--byId", o.udid, "--bundle", appId, "--setPermissions", APPLESIMUTILS_ALLOW], { timeoutMs: 120_000 });
      if (r.code !== 0) r = await run("applesimutils", ["--byId", o.udid, "--bundle", appId, "--setPermissions", APPLESIMUTILS_ALLOW], { timeoutMs: 120_000 });
      if (r.code !== 0) lines.push(`(applesimutils permissions failed, as Maestro carries on: ${(r.err || r.out).trim().slice(-200)})`);
      await simctl(["privacy", o.udid, "grant", "location-always", appId], "simctl privacy grant location-always");
      await http("setPermissions", { permissions: { notifications: "allow" } });
      // Maestro.launchApp(stopIfRunning = true)
      recentScroll = false;
      await http("terminateApp", { appId });
      await simctl(["launch", o.udid, appId], `simctl launch ${appId}`);
      return { mutating: true, label: `Launch app "${appId}"${a.clearState ? " with clear state" : ""}` };
    }

    async function waitForAnimationToEnd() {
      // ScreenshotUtils.waitUntilScreenIsStatic(15 s): two screenshots until they differ <= 0.005 %.
      const end = Date.now() + ANIMATION_TIMEOUT_MS;
      do {
        check();
        try {
          const a = await screenshot();
          const b = await screenshot();
          if (a.equals(b)) return;
          const diff = differencePercent(decodePng(a), decodePng(b));
          if (diff != null && diff <= SCREENSHOT_DIFF_THRESHOLD) return;
        } catch (e) {
          if (e instanceof TransportError || (e instanceof FlowError && /timed out/.test(e.message))) throw e;
        }
      } while (Date.now() < end);
    }

    // ---- the commands ----
    async function exec(cmd) {
      let name, arg;
      if (typeof cmd === "string") { name = cmd; arg = null; }
      else if (cmd && typeof cmd === "object" && Object.keys(cmd).length === 1) { name = Object.keys(cmd)[0]; arg = cmd[name]; }
      else throw new FlowError(`unsupported command ${JSON.stringify(cmd)}`);
      switch (name) {
        case "tapOn":
          return tapOn(arg);
        case "inputText": {
          check();
          await http("inputText", { text: String(arg), appIds: [] });
          await settle(null, null);
          return { mutating: true, label: `Input text ${arg}` };
        }
        case "eraseText": {
          const count = arg == null ? MAX_ERASE_CHARACTERS : Number(typeof arg === "object" ? arg.charactersToErase : arg);
          check();
          await http("eraseText", { charactersToErase: count, appIds: [] });
          await settle(null, null);
          return { mutating: true, label: `Erase ${count} characters` };
        }
        case "hideKeyboard":
          await hideKeyboard();
          return { mutating: true, label: "Hide Keyboard" };
        case "swipe": {
          for (const k of Object.keys(arg ?? {})) if (!["start", "end", "duration", "waitToSettleTimeoutMs"].includes(k)) throw new FlowError(`unsupported swipe field ${k}`);
          const d = await deviceInfo();
          const duration = arg.duration != null ? Number(arg.duration) : 400;
          const rel = String(arg.start).includes("%");
          const [sx, sy] = parsePoint(arg.start), [ex, ey] = parsePoint(arg.end);
          const start = rel ? { x: Math.trunc((d.widthPoints * sx) / 100), y: Math.trunc((d.heightPoints * sy) / 100) } : { x: sx, y: sy };
          const end = rel ? { x: Math.trunc((d.widthPoints * ex) / 100), y: Math.trunc((d.heightPoints * ey) / 100) } : { x: ex, y: ey };
          await driverSwipe(start, end, duration);
          recentScroll = true;
          await settle(null, arg.waitToSettleTimeoutMs != null ? Number(arg.waitToSettleTimeoutMs) : null);
          return { mutating: true, label: `Swipe from (${arg.start}) to (${arg.end}) in ${duration} ms` };
        }
        case "waitForAnimationToEnd":
          await waitForAnimationToEnd();
          return { mutating: true, label: "Wait for animation to end" };
        case "extendedWaitUntil": {
          const timeout = arg.timeout != null ? Number(arg.timeout) : LOOKUP_TIMEOUT_MS;
          if (!Number.isFinite(timeout)) throw new FlowError(`bad timeout ${arg.timeout}`);
          const { timeout: _t, ...cond } = arg;
          const label = `Assert that ${describeCondition(cond)}`;
          if (!(await evaluate(cond, timeout))) throw new FlowError(`Assertion is false: ${describeCondition(cond)}`);
          return { mutating: false, label };
        }
        case "runFlow": {
          for (const k of Object.keys(arg ?? {})) if (!["when", "commands"].includes(k)) throw new FlowError(`unsupported runFlow field ${k}`);
          const label = `Run flow${arg.when ? ` when ${describeCondition(arg.when)}` : ""}`;
          if (arg.when && !(await evaluate(arg.when, OPTIONAL_LOOKUP_TIMEOUT_MS))) return { skipped: true, label };
          lines.push(`${label}...`);
          const mutating = await runCommands(arg.commands ?? [], "  ");
          return { mutating, label };
        }
        case "openLink": {
          await simctl(["openurl", o.udid, String(arg)], "openLink");
          await settle(null, null);
          return { mutating: true, label: `Open ${arg}` };
        }
        case "launchApp":
          return launchApp(arg);
        case "takeScreenshot": {
          const file = join(debugDir, `${String(arg)}.png`);
          check();
          writeFileSync(file, await screenshot());
          return { mutating: false, label: `Take screenshot ${arg}` };
        }
        default:
          throw new FlowError(`unsupported command ${name}`);
      }
    }

    async function runCommands(cmds, indent = "") {
      let any = false;
      for (const cmd of cmds) {
        check();
        const s = Date.now();
        let r;
        try {
          r = await exec(cmd);
        } catch (e) {
          const label = typeof cmd === "string" ? cmd : Object.keys(cmd ?? {})[0];
          lines.push(`${indent}${label}... FAILED (${Date.now() - s} ms)`);
          throw e;
        }
        const state = r.warned ? "WARNED" : r.skipped ? "SKIPPED" : "COMPLETED";
        lines.push(`${indent}${r.label}... ${state} (${Date.now() - s} ms)${r.message ? `: ${r.message}` : ""}`);
        if (r.mutating) { lastInteraction = Date.now(); any = true; }
      }
      return any;
    }

    let ok = false;
    let err = "";
    try {
      const { commands } = parseFlow(readFileSync(join(o.flowsDir, `${name}.yaml`), "utf8"), { APP_ID: o.appId, ...env });
      await ensureRunner();
      lastInteraction = Date.now();
      await runCommands(commands);
      ok = true;
    } catch (e) {
      err = e instanceof Error ? e.message : String(e);
      if (e instanceof TransportError) stopRunner(); // the next command starts a fresh runner, as a new maestro run would
      try {
        writeFileSync(join(debugDir, "hierarchy-at-failure.json"), JSON.stringify(await viewHierarchy(), null, 2));
        writeFileSync(join(debugDir, "screenshot-at-failure.png"), await screenshot());
      } catch {
        // the runner itself failed
      }
    }
    const out = `${lines.join("\n")}\n${ok ? "Flow passed" : `Flow failed: ${err}`}\n`;
    writeFileSync(join(o.workDir, `flow-${id}-${name}.log`), out);
    log(`maestro ${name} ${ok ? "ok" : "FAILED (xcuitest)"} in ${Date.now() - t0} ms`);
    return { ok, out };
  }

  function flow(name, env = {}, { timeoutMs = 180_000 } = {}) {
    return enqueue(() => runFlow(name, env, { timeoutMs }));
  }

  /** The accessibility tree as JSON, as `maestro hierarchy` prints it. */
  function hierarchy() {
    return enqueue(async () => {
      try {
        await ensureRunner();
        return await viewHierarchy();
      } catch (e) {
        if (e instanceof TransportError) stopRunner();
        throw new Error(`xcuitest hierarchy failed: ${e.message}`);
      }
    });
  }

  return {
    flow,
    hierarchy,
    idle: () => chain,
    get busy() { return pending > 0; },
    /** Stops the runner this client started (the run is over). */
    close: () => enqueue(async () => stopRunner()),
  };
}
