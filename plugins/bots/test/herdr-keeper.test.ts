/**
 * HT1 (22 Dec): a herdr server the plugin starts belongs to the daemon that started it. Real processes:
 * a fake `herdr` (a node script that serves `server` and `session list --json`), a fake daemon (a node
 * process), the keeper string as the plugin runs it, and HerdrInstance's default start.
 */
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { HERDR_KEEPER_JS, HERDR_KEEPER_TITLE, herdrOwnerPid } from "../server/herdr-keeper";
import { HerdrInstance } from "../server/herdr-instance";

const dir = join(import.meta.dirname, "..", ".test-tmp-herdr-keeper");
rmSync(dir, { recursive: true, force: true });
mkdirSync(dir, { recursive: true });
const started: ChildProcess[] = [];
const serverPids = new Set<number>();
after(() => {
  for (const child of started) {
    try {
      child.kill("SIGKILL");
    } catch {}
  }
  for (const pid of serverPids) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {}
  }
  rmSync(dir, { recursive: true, force: true });
});

/** A fake herdr: `server` writes <state>/server.pid and runs until SIGTERM; `session list --json` reports it. */
const fakeHerdr = join(dir, "herdr");
writeFileSync(
  fakeHerdr,
  `#!${process.execPath}
const fs = require("node:fs"), path = require("node:path");
const state = process.env.FAKE_HERDR_STATE, pidFile = path.join(state, "server.pid");
const args = process.argv.slice(2);
if (args[0] === "server") {
  fs.writeFileSync(pidFile, String(process.pid));
  process.on("SIGTERM", () => { fs.rmSync(pidFile, { force: true }); process.exit(0); });
  setInterval(() => {}, 1000);
} else if (args[0] === "session" && args[1] === "list") {
  let running = false;
  try { process.kill(Number(fs.readFileSync(pidFile, "utf8")), 0); running = true; } catch {}
  const name = process.env.HERDR_SESSION;
  process.stdout.write(JSON.stringify({ sessions: [{ name, running, socket_path: path.join(state, "herdr.sock") }] }));
} else process.exit(2);
`,
);
chmodSync(fakeHerdr, 0o755);

let n = 0;
function stateDir(): string {
  const d = join(dir, `s${n++}`);
  mkdirSync(d);
  return d;
}

function fakeDaemon(): ChildProcess {
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
  started.push(child);
  return child;
}

const env = (state: string): NodeJS.ProcessEnv => ({ ...process.env, FAKE_HERDR_STATE: state });

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  // A zombie still answers kill(0): count it as gone.
  try {
    return !/^\d+ \(.*\) Z /.test(readFileSync(`/proc/${pid}/stat`, "utf8"));
  } catch {
    return true;
  }
}

async function until(what: string, check: () => boolean, ms = 5000): Promise<void> {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

async function serverPid(state: string): Promise<number> {
  const file = join(state, "server.pid");
  await until("the herdr server", () => existsSync(file) && readFileSync(file, "utf8").length > 0);
  const pid = Number(readFileSync(file, "utf8"));
  serverPids.add(pid);
  return pid;
}

function keeper(owner: number, state: string): ChildProcess {
  const child = spawn(process.execPath, ["-e", HERDR_KEEPER_JS, HERDR_KEEPER_TITLE, String(owner), fakeHerdr], {
    env: env(state),
    detached: true,
    stdio: "ignore",
  });
  started.push(child);
  return child;
}

test("keeper: the server runs while its owner lives and stops when the owner is SIGKILLed", async () => {
  const daemon = fakeDaemon();
  const state = stateDir();
  const k = keeper(daemon.pid!, state);
  const server = await serverPid(state);
  await new Promise((r) => setTimeout(r, 300));
  assert.ok(alive(server), "server still running while the owner lives");
  daemon.kill("SIGKILL");
  await until("the server to stop after its owner died", () => !alive(server));
  await until("the keeper to exit", () => !alive(k.pid!));
});

test("keeper: SIGTERM or SIGINT to the keeper stops the server", async () => {
  for (const signal of ["SIGTERM", "SIGINT"] as const) {
    const daemon = fakeDaemon();
    const state = stateDir();
    const k = keeper(daemon.pid!, state);
    const server = await serverPid(state);
    k.kill(signal);
    await until(`the server to stop after ${signal} to the keeper`, () => !alive(server));
    daemon.kill("SIGKILL");
  }
});

test("keeper: an owner already gone starts nothing; bad arguments exit 2", async () => {
  const daemon = fakeDaemon();
  daemon.kill("SIGKILL");
  await until("the fake daemon to exit", () => !alive(daemon.pid!));
  const state = stateDir();
  const k = keeper(daemon.pid!, state);
  const code = await new Promise<number | null>((r) => k.on("exit", (c) => r(c)));
  assert.equal(code, 0);
  assert.equal(existsSync(join(state, "server.pid")), false);
  const bad = spawn(process.execPath, ["-e", HERDR_KEEPER_JS, HERDR_KEEPER_TITLE, "nope", fakeHerdr], { stdio: "ignore" });
  const badCode = await new Promise<number | null>((r) => bad.on("exit", (c) => r(c)));
  assert.equal(badCode, 2);
});

test("HerdrInstance (no service manager) starts the server through the keeper: it dies with its daemon", async () => {
  const daemon = fakeDaemon();
  const state = stateDir();
  const inst = new HerdrInstance("t-keeper", { bin: fakeHerdr, env: env(state), ownerPid: daemon.pid! });
  const info = await inst.ready();
  assert.equal(info?.running, true);
  const server = await serverPid(state);
  // A second instance (a plugin reload in the same daemon) uses the running server, starts none.
  const again = await new HerdrInstance("t-keeper", { bin: fakeHerdr, env: env(state), ownerPid: daemon.pid! }).ready();
  assert.equal(again?.running, true);
  assert.equal(Number(readFileSync(join(state, "server.pid"), "utf8")), server);
  daemon.kill("SIGKILL");
  await until("the plugin-started server to stop with its daemon", () => !alive(server));
});

test("herdrOwnerPid: the forking daemon for an IPC child, else this process", () => {
  assert.equal(herdrOwnerPid({ pid: 50, ppid: 40, send: (() => true) as NodeJS.Process["send"] }), 40);
  assert.equal(herdrOwnerPid({ pid: 50, ppid: 40, send: undefined }), 50);
  assert.equal(herdrOwnerPid({ pid: 50, ppid: 1, send: (() => true) as NodeJS.Process["send"] }), 50);
});
