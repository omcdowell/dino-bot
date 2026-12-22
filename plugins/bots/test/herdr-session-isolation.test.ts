/**
 * HT2 (22 Dec): a lab or test daemon (no service manager) never starts, adopts or uses the live bots'
 * herdr session `paseo-bots`, in either order. Real processes: the real `herdr-serve` loop
 * (lib/herdr.mjs serveHerdr + herdrServeDeps, what dinobot-herdr.service runs), a fake `herdr`
 * that keeps one server per session (a second `server` for a running session exits 1, as herdr
 * does), and the plugin's HerdrInstance with the settings an installer writes
 * (`herdr.session: "paseo-bots"`).
 */
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { after, test } from "node:test";
import { HerdrInstance, herdrSessionFor } from "../server/herdr-instance";
import { DEFAULT_HERDR_SESSION, parseSettings } from "../server/settings";

const LIVE = DEFAULT_HERDR_SESSION;
const dir = join(import.meta.dirname, "..", ".test-tmp-herdr-session-isolation");
rmSync(dir, { recursive: true, force: true });
mkdirSync(dir, { recursive: true });
const started: ChildProcess[] = [];
const pids = new Set<number>();
after(() => {
  for (const child of started) {
    try {
      child.kill("SIGKILL");
    } catch {}
  }
  for (const pid of pids) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {}
  }
  rmSync(dir, { recursive: true, force: true });
});

/**
 * A fake herdr with one server per session under $FAKE_HERDR_ROOT/<session>/: `server` claims
 * server.pid (exit 1 "already running" when a live one holds it), `session list --json` reports
 * every session, `agent list` answers when the session's server runs.
 */
const fakeHerdr = join(dir, "herdr");
writeFileSync(
  fakeHerdr,
  `#!${process.execPath}
const fs = require("node:fs"), path = require("node:path");
const root = process.env.FAKE_HERDR_ROOT, session = process.env.HERDR_SESSION || "default";
const live = (s) => { try { const pid = Number(fs.readFileSync(path.join(root, s, "server.pid"), "utf8")); process.kill(pid, 0); return pid; } catch { return 0; } };
const args = process.argv.slice(2);
if (args[0] === "server") {
  if (live(session)) { process.stderr.write("already running\\n"); process.exit(1); }
  fs.mkdirSync(path.join(root, session), { recursive: true });
  fs.writeFileSync(path.join(root, session, "server.pid"), String(process.pid));
  const bye = () => { fs.rmSync(path.join(root, session, "server.pid"), { force: true }); process.exit(0); };
  process.on("SIGTERM", bye); process.on("SIGINT", bye);
  setInterval(() => {}, 1000);
} else if (args[0] === "session" && args[1] === "list") {
  const names = new Set([session, ...(fs.existsSync(root) ? fs.readdirSync(root) : [])]);
  const sessions = [...names].map((name) => ({ name, running: live(name) > 0, socket_path: path.join(root, name, "herdr.sock") }));
  process.stdout.write(JSON.stringify({ sessions }));
} else if (args[0] === "agent" && args[1] === "list") {
  process.exit(live(session) ? 0 : 1);
} else process.exit(2);
`,
);
chmodSync(fakeHerdr, 0o755);

const herdrLib = pathToFileURL(join(import.meta.dirname, "..", "..", "..", "lib", "herdr.mjs")).href;
const SERVE_JS = `
const [lib, bin, session] = process.argv.slice(1);
const { serveHerdr, herdrServeDeps } = await import(lib);
process.exitCode = await serveHerdr({ session, watchMs: 100, ...herdrServeDeps(bin, session) });
`;

let n = 0;
function hostDir(): string {
  const d = join(dir, `h${n++}`);
  mkdirSync(join(d, "herdr"), { recursive: true });
  return d;
}

/** The daemon env with no service manager and no inherited herdr pane variables. */
function baseEnv(host: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, FAKE_HERDR_ROOT: join(host, "herdr") };
  for (const name of Object.keys(env)) if (name.startsWith("HERDR_") || name === "PASEO_BOTS_HERDR_MANAGED") delete env[name];
  return env;
}

/** The live service: `dinobot herdr-serve --session paseo-bots`'s loop, with its log captured. */
function service(host: string): { child: ChildProcess; log: () => string } {
  let log = "";
  const child = spawn(process.execPath, ["--input-type=module", "-e", SERVE_JS, herdrLib, fakeHerdr, LIVE], {
    env: baseEnv(host),
    stdio: ["ignore", "ignore", "pipe"],
  });
  child.stderr!.on("data", (d) => (log += String(d)));
  started.push(child);
  return { child, log: () => log };
}

/** A lab daemon (a long-lived process the plugin's keeper belongs to) and its plugin's herdr instance. */
function lab(host: string): HerdrInstance {
  const daemon = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
  started.push(daemon);
  const env = { ...baseEnv(host), PASEO_HOME: join(host, "lab", "paseo") };
  // The settings file an installer writes names the session explicitly.
  return HerdrInstance.fromSettings(parseSettings({ herdr: { session: LIVE } }), { bin: fakeHerdr, env, ownerPid: daemon.pid! });
}

function serverPid(host: string, session: string): number {
  try {
    const pid = Number(readFileSync(join(host, "herdr", session, "server.pid"), "utf8"));
    if (pid > 0) pids.add(pid);
    return pid;
  } catch {
    return 0;
  }
}

function ppid(pid: number): number {
  try {
    return Number(readFileSync(`/proc/${pid}/stat`, "utf8").split(") ")[1]!.split(" ")[1]);
  } catch {
    return 0;
  }
}

async function until(what: string, check: () => boolean, ms = 8000): Promise<void> {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

test("lab first, then the service: the service runs its own live server, it does not adopt the lab's", async () => {
  const host = hostDir();
  const inst = lab(host);
  const info = await inst.ready();
  assert.equal(info?.running, true, "the lab's herdr runs");
  const svc = service(host);
  // Either the service adopts something (the bug) or its own child serves the live session.
  await until("the service to serve or adopt the live session", () => /adopting/.test(svc.log()) || ppid(serverPid(host, LIVE)) === svc.child.pid);
  assert.doesNotMatch(svc.log(), /adopting/, "the service adopted a server it did not start");
  assert.equal(ppid(serverPid(host, LIVE)), svc.child.pid, "the live session's server is the service's own child");
  assert.notEqual(inst.session, LIVE, "the lab daemon uses its own session");
  assert.equal((await inst.agentEnv()).HERDR_SESSION, inst.session);
  svc.child.kill("SIGTERM");
});

test("service first, then the lab: the lab never uses the live session", async () => {
  const host = hostDir();
  const svc = service(host);
  await until("the service's live server", () => ppid(serverPid(host, LIVE)) === svc.child.pid);
  const live = serverPid(host, LIVE);
  const inst = lab(host);
  const info = await inst.ready();
  assert.equal(info?.running, true, "the lab's herdr runs");
  assert.notEqual(inst.session, LIVE, "the lab daemon uses its own session");
  assert.notEqual(info?.name, LIVE);
  const agentEnv = await inst.agentEnv();
  assert.notEqual(agentEnv.HERDR_SESSION, LIVE, "the lab's bots would start workers in the live session");
  assert.notEqual(agentEnv.HERDR_SOCKET_PATH, join(host, "herdr", LIVE, "herdr.sock"));
  assert.equal(serverPid(host, LIVE), live, "the live server is untouched");
  assert.equal(ppid(live), svc.child.pid);
  assert.doesNotMatch(svc.log(), /adopting/);
  svc.child.kill("SIGTERM");
});

test("herdrSessionFor: the live name only with a service manager; labs get one tied to PASEO_HOME", () => {
  const a = { PASEO_HOME: "/srv/lab-a/paseo" };
  const b = { PASEO_HOME: "/srv/lab-b/paseo" };
  const managed = { ...a, PASEO_BOTS_HERDR_MANAGED: "1" };
  assert.equal(herdrSessionFor(LIVE, managed), LIVE);
  const forA = herdrSessionFor(LIVE, a);
  assert.match(forA!, /^paseo-bots-[0-9a-f]{8}$/);
  assert.equal(herdrSessionFor(LIVE, { PASEO_HOME: "/srv/lab-a/./paseo/" }), forA, "same home, same session");
  assert.notEqual(herdrSessionFor(LIVE, b), forA, "another home, another session");
  // No PASEO_HOME: the daemon's default home, ~/.paseo.
  assert.equal(herdrSessionFor(LIVE, { HOME: homedir() }), herdrSessionFor(LIVE, { PASEO_HOME: join(homedir(), ".paseo") }));
  assert.equal(herdrSessionFor(LIVE, { PASEO_HOME: "~/.paseo" }), herdrSessionFor(LIVE, { PASEO_HOME: join(homedir(), ".paseo") }));
  // Another name set in the settings, or null (the user's own server): kept as set.
  assert.equal(herdrSessionFor("rl1-lab", a), "rl1-lab");
  assert.equal(herdrSessionFor(null, a), null);
  assert.equal(existsSync(join(dir, "herdr")), true);
});
