// Maestro and simctl, serialised. One Maestro command at a time per simulator: two Maestro
// processes share the simulator's XCTest driver and trip over each other, so every flow and every
// hierarchy dump goes through one queue.
import { spawn } from "node:child_process";
import { mkdirSync, writeFileSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";

export function run(cmd, args, { timeoutMs = 300_000, input, env } = {}) {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { stdio: ["pipe", "pipe", "pipe"], env: env ? { ...process.env, ...env } : process.env });
    let out = "", err = "";
    child.stdout.on("data", (d) => { out += d; });
    child.stderr.on("data", (d) => { err += d; });
    const t = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
    child.on("error", (e) => { clearTimeout(t); resolve({ code: -1, out, err: err + String(e) }); });
    child.on("close", (code) => { clearTimeout(t); resolve({ code, out, err }); });
    if (input != null) child.stdin.end(input); else child.stdin.end();
  });
}

/**
 * driverPort: the iOS driver's host port for `maestro hierarchy`. Without it every hierarchy dump on
 * the Mac starts (or reuses) a driver on Maestro's fixed 22087, and with two simulators at once a dump
 * can come from the other simulator's driver (seen 12 Dec: J2 read the other slot's screen). Flows
 * (`maestro test`) already pick a free port per run.
 * @param {{ udid: string, appId: string, flowsDir: string, workDir: string, maestro?: string, driverPort?: number|string, log?: (s: string) => void }} o
 */
export function createMaestro(o) {
  const bin = o.maestro ?? "maestro";
  const log = o.log ?? (() => {});
  let chain = Promise.resolve();
  let pending = 0;
  let n = 0;
  mkdirSync(o.workDir, { recursive: true });

  function enqueue(fn) {
    pending += 1;
    const p = chain.then(fn).finally(() => { pending -= 1; });
    chain = p.catch(() => {});
    return p;
  }

  /** Runs flows/<name>.yaml with -e KEY=VALUE pairs. Resolves { ok, out }. */
  function flow(name, env = {}, { timeoutMs = 180_000 } = {}) {
    return enqueue(async () => {
      const id = String(++n).padStart(3, "0");
      const args = ["--udid", o.udid, "test", join(o.flowsDir, `${name}.yaml`), "-e", `APP_ID=${o.appId}`];
      for (const [k, v] of Object.entries(env)) args.push("-e", `${k}=${v}`);
      args.push("--debug-output", join(o.workDir, `flow-${id}-${name}`));
      const t0 = Date.now();
      const r = await run(bin, args, { timeoutMs });
      const ok = r.code === 0;
      writeFileSync(join(o.workDir, `flow-${id}-${name}.log`), `${r.out}\n${r.err}`);
      if (ok) dropSimulatorLogs(join(o.workDir, `flow-${id}-${name}`));
      log(`maestro ${name} ${ok ? "ok" : `FAILED (${r.code})`} in ${Date.now() - t0} ms`);
      return { ok, out: r.out + r.err };
    });
  }

  /** The accessibility tree as JSON (maestro hierarchy). */
  function hierarchy() {
    return enqueue(async () => {
      const port = o.driverPort ? ["--driver-host-port", String(o.driverPort)] : [];
      const r = await run(bin, ["--udid", o.udid, ...port, "hierarchy"], { timeoutMs: 120_000 });
      const i = r.out.indexOf("{");
      if (r.code !== 0 || i < 0) throw new Error(`maestro hierarchy failed (${r.code}): ${(r.err || r.out).slice(-400)}`);
      return JSON.parse(firstJsonObject(r.out.slice(i)));
    });
  }

  return {
    flow,
    hierarchy,
    /** Resolves when every queued Maestro command has finished. */
    idle: () => chain,
    get busy() { return pending > 0; },
  };
}

/** The first complete JSON object of a text (braces inside strings skipped). maestro hierarchy
 * sometimes prints more after the tree ("Unexpected non-whitespace character after JSON": 2 of a
 * single run's dumps, 9 when two runs share the Mac), and a dump that failed to parse reads as an
 * empty screen. Text with no complete object is returned whole, so JSON.parse reports the error. */
export function firstJsonObject(text) {
  let depth = 0, inStr = false, esc = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inStr) {
      if (esc) esc = false;
      else if (c === "\\") esc = true;
      else if (c === '"') inStr = false;
    } else if (c === '"') inStr = true;
    else if (c === "{") depth++;
    else if (c === "}" && --depth === 0) return text.slice(0, i + 1);
  }
  return text;
}

/** Maestro copies the whole simulator's system log into every flow's debug output
 * (logs/device-simulator.log, 2-15 MB each: 246 of a run's 354 MB on 12 Dec). The app's own log is
 * device.log; a passed flow's copy goes, a failed flow keeps its copy. */
export function dropSimulatorLogs(dir) {
  let names = [];
  try { names = readdirSync(dir, { recursive: true }); } catch { return 0; }
  let n = 0;
  for (const f of names) {
    if (String(f).split(/[\\/]/).pop() !== "device-simulator.log") continue;
    rmSync(join(dir, String(f)), { force: true });
    n += 1;
  }
  return n;
}

export function createSimctl(udid) {
  const x = (...args) => run("xcrun", ["simctl", ...args], { timeoutMs: 180_000 });
  return {
    udid,
    async openUrl(url) {
      const r = await x("openurl", udid, url);
      if (r.code !== 0) throw new Error(`simctl openurl failed: ${r.err}`);
    },
    async launch(appId) {
      const r = await x("launch", udid, appId);
      if (r.code !== 0) throw new Error(`simctl launch failed: ${r.err}`);
    },
    async terminate(appId) {
      await x("terminate", udid, appId); // fails harmlessly when the app is not running
    },
    /** "light" or "dark": the simulator's appearance (the app follows it with its default theme, auto). */
    async appearance(mode) {
      const r = await x("ui", udid, "appearance", mode);
      if (r.code !== 0) throw new Error(`simctl ui appearance failed: ${r.err}`);
    },
    async screenshot(file) {
      const r = await x("io", udid, "screenshot", "--type=png", file);
      if (r.code !== 0) throw new Error(`simctl screenshot failed: ${r.err}`);
      return readFileSync(file);
    },
  };
}

/** Leaf texts of a maestro hierarchy, top to bottom (an element whose descendants carry text is a container). */
export function screenTexts(root) {
  const out = [];
  (function walk(n) {
    const kids = n?.children ?? [];
    const before = out.length;
    for (const c of kids) walk(c);
    const a = n?.attributes ?? {};
    const t = String(a.text || a.accessibilityText || "").trim();
    if (t && out.length === before) {
      const m = String(a.bounds ?? "").match(/\[(-?[\d.]+),(-?[\d.]+)\]/);
      out.push({ text: t, id: a["resource-id"] || "", y: m ? Number(m[2]) : 0 });
    }
  })(root);
  return out.sort((p, q) => p.y - q.y);
}
