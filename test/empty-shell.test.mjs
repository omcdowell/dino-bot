// Every command of an install works from an empty shell (cron, a service, a plain new terminal) and
// from a shell set up for another DinoBot: its wrapper names its own daemon home, secrets folder and
// data root. v0.1.27: `dinobot update` waited 20 minutes for "busy" bots and gave up, because
// `bot-restart wait-idle` asked ~/.paseo ("daemon not running") and counted that as a bot mid-turn.
//   node --test test/empty-shell.test.mjs   (temp HOMEs under ./.test-tmp-empty-shell)
//
// Real: the wrappers (lib/config.mjs), the installer code, bot-restart, bot-worker and bot-dm's
// connection (bot-dm/paseo.ts). Stand-ins: the daemon and its CLI (they pick a daemon the way
// paseo/packages/cli/src/utils/daemon-target.ts does) and herdr.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, cpSync, existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import net from "node:net";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { pathToFileURL } from "node:url";
import { writeWrappers } from "../lib/config.mjs";
import { isOwnAddress } from "../lib/own-address.mjs";
import { layout, PRODUCT_ID } from "../lib/util.mjs";

const ROOT = join(import.meta.dirname, "..");
const TMP = join(ROOT, ".test-tmp-empty-shell");
const BOTS = join(ROOT, "plugins", "bots");
const url = (...p) => JSON.stringify(pathToFileURL(join(...p)).href);

/** Which daemon a client reaches, by the real CLI's rules. */
const TARGET = `import { readFileSync } from "node:fs";
import { join } from "node:path";
const E = process.env;
const fail = (code, message) => { throw Object.assign(new Error(message), { code }); };
export function selectDaemonTarget({ home, host } = {}) {
  if (home || host) return { home, host };
  if (E.PASEO_HOME && E.PASEO_HOST) fail("TARGET_AMBIGUOUS", "PASEO_HOME and PASEO_HOST are both set");
  return E.PASEO_HOST ? { host: E.PASEO_HOST } : { home: E.PASEO_HOME || join(E.HOME, ".paseo") };
}
export async function connectToDaemon({ target }) {
  if (target.host) fail("DAEMON_NOT_RUNNING", "nothing at " + target.host);
  let daemon;
  try { daemon = JSON.parse(readFileSync(join(target.home, "paseo.pid"), "utf8")); process.kill(daemon.pid, 0); }
  catch { fail("DAEMON_NOT_RUNNING", "Daemon is not running for " + target.home); }
  if (E.PASEO_PASSWORD) { if (E.PASEO_PASSWORD !== daemon.password) fail("AUTH_REQUIRED", "wrong password"); }
  else {
    let credential = null;
    try { credential = readFileSync(join(E.PASEO_SECRETS_DIR || target.home, "local-credential"), "utf8"); } catch {}
    if (credential !== daemon.credential) fail("AUTH_REQUIRED", "no credential for " + target.home);
  }
  const list = () => JSON.parse(readFileSync(join(target.home, "agents.json"), "utf8"));
  return {
    home: target.home,
    list,
    fetchAgents: async () => ({ entries: list().map((agent) => ({ agent: { labels: {}, ...agent } })), pageInfo: { hasMore: false } }),
    fetchAgent: async () => null, sendAgentMessage: async () => {}, close: async () => {},
  };
}
`;
/** bin/paseo of the app: \`daemon run\` (pid lock, listens on PASEO_LISTEN) and \`ls\`. */
const PASEO = `import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { connectToDaemon, selectDaemonTarget } from "../dist/utils/daemon-target.js";
const a = process.argv.slice(2), E = process.env;
const flag = (n) => (a.includes(n) ? a[a.indexOf(n) + 1] : undefined);
if (a[0] === "daemon" && a[1] === "run") {
  const home = flag("--home");
  const credential = readFileSync(join(E.PASEO_SECRETS_DIR, "local-credential"), "utf8");
  createServer((s) => { s.on("error", () => {}); s.once("data", () => s.end("HTTP/1.1 101 Switching Protocols\\r\\n\\r\\n")); }).listen(Number(E.PASEO_LISTEN.split(":")[1]), "127.0.0.1", () =>
    writeFileSync(join(home, "paseo.pid"), JSON.stringify({ pid: process.pid, credential, password: E.PASEO_PASSWORD })));
  // Gone with the test run, however it ends.
  setInterval(() => { try { process.kill(${process.pid}, 0); } catch { process.exit(0); } }, 1000);
} else {
  try {
    const c = await connectToDaemon({ target: selectDaemonTarget({ home: flag("--home"), host: flag("--host") }) });
    if (c.home) appendFileSync(join(c.home, "reached"), a.join(" ") + "\\n");
    if (a[0] === "env") console.log(JSON.stringify(E));
    else console.log(JSON.stringify(c.list()));
  } catch (e) {
    console.error(JSON.stringify({ error: { code: e.code, message: e.message } }, null, 2));
    process.exitCode = 1;
  }
}
`;
/** herdr answers for the install's own session only. */
const HERDR = `#!/bin/sh
[ "$HERDR_SESSION" = paseo-bots ] || { echo "no server" >&2; exit 1; }
echo '{"result":{"agents":[{"name":"wp-one","agent_status":"working","pane_id":"w1:p1"}]}}'
`;

const executable = (file, text) => {
  writeFileSync(file, text);
  chmodSync(file, 0o755);
};

function app(dir, { version, built }) {
  for (const d of ["node/bin", "installer", "daemon/bin", "daemon/dist/utils", "bots/bin"]) mkdirSync(join(dir, d), { recursive: true });
  executable(join(dir, "node/bin/node"), `#!/bin/sh\nexec "${process.execPath}" "$@"\n`);
  cpSync(join(ROOT, "lib"), join(dir, "installer/lib"), { recursive: true });
  const product = join(dir, "installer/lib/product.json");
  writeFileSync(product, JSON.stringify({ ...JSON.parse(readFileSync(product, "utf8")), version }));
  writeFileSync(join(dir, "MANIFEST.json"), JSON.stringify({ built }));
  writeFileSync(join(dir, "daemon/package.json"), JSON.stringify({ type: "module", version: "0.11.2" }));
  writeFileSync(join(dir, "daemon/dist/utils/daemon-target.js"), TARGET);
  writeFileSync(join(dir, "daemon/dist/utils/client.js"), `export { connectToDaemon } from "./daemon-target.js";\n`);
  writeFileSync(join(dir, "daemon/bin/paseo"), PASEO);
  // The real bot-restart, without its 15 s between checks, and giving up after 5 s instead of 20 minutes.
  writeFileSync(join(dir, "bots/bin/bot-restart.mjs"), `process.argv.push("--gap", "0.05", "--timeout", "5");\nawait (await import(${url(BOTS, "bot-restart/cli.ts")})).main();\n`);
  // The root suite runs with nothing installed (release.yml), and bot-worker loads zod for message schemas
  // that `add` and `list` never use: without zod, a stand-in that answers every call with itself.
  writeFileSync(join(dir, "bots/bin/bot-worker.mjs"), `import { registerHooks } from "node:module";
const STAND_IN = "data:text/javascript," + encodeURIComponent("export const z = new Proxy(function () {}, { get: (t, k) => (typeof k === 'symbol' ? undefined : z), apply: () => z });");
registerHooks({ resolve(name, context, next) {
  if (name !== "zod") return next(name, context);
  try { return next(name, context); } catch { return { url: STAND_IN, shortCircuit: true }; }
} });
await (await import(${url(BOTS, "bot-worker/cli.ts")})).main();
`);
  // bot-dm's own connection; its command line needs zod, which the root suite does not install.
  writeFileSync(join(dir, "bots/bin/bot-dm.mjs"), `const c = await (await import(${url(BOTS, "bot-dm/paseo.ts")})).connectPaseo();\nconsole.log(JSON.stringify((await c.listAgents()).map((a) => a.id)));\n`);
}

const freePort = () =>
  new Promise((resolve) => {
    const s = net.createServer().listen(0, "127.0.0.1", () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });

/** What cron gives a job. DINOBOT_ALLOW_UNSIGNED and DINOBOT_NO_PATH_LINK are the tests' own. */
const empty = (I) => ({ HOME: I.home, PATH: "/usr/bin:/bin" });
/** A shell set up for another DinoBot: what a ~/.bashrc that exports them does, or a pane of the first install. */
const shellOf = (other, I) => ({
  ...empty(I),
  DINOBOT_HOME: other.L.root,
  PASEO_HOME: other.L.paseoHome,
  PASEO_SECRETS_DIR: join(other.L.root, "secrets"),
  PASEO_PASSWORD: `pw-${other.name}`,
  PASEO_HOST: "127.0.0.1:1",
  PASEO_BOTS_ROOT: join(other.home, "bots"),
});

function cmd(I, name, args, env = empty(I)) {
  const r = spawnSync(join(I.L.bin, name), args, { env: { ...env, DINOBOT_ALLOW_UNSIGNED: "1", DINOBOT_NO_PATH_LINK: "1" }, cwd: I.home, encoding: "utf8", timeout: 90_000 });
  return { code: r.status, out: r.stdout, all: r.stdout + r.stderr };
}

async function install(name) {
  const home = join(TMP, name);
  const L = layout({ HOME: home });
  const I = { name, home, L };
  app(L.app, { version: "0.1.8", built: "old" });
  for (const d of [L.paseoHome, join(L.root, "secrets"), L.bin, L.logs]) mkdirSync(d, { recursive: true });
  const port = await freePort();
  writeFileSync(L.state, JSON.stringify({ tarballSha256: "old", serviceMode: "none", port }));
  writeFileSync(join(L.root, "secrets", "local-credential"), `cred-${name}`);
  writeFileSync(join(L.paseoHome, "server-id"), `srv_${name}\n`);
  writeFileSync(join(L.paseoHome, "daemon-keypair.json"), JSON.stringify({ publicKeyB64: `pub-${name}` }));
  agents(I, "idle");
  executable(join(L.bin, "herdr"), HERDR);
  writeFileSync(L.envFile, `HOME=${home}\nPASEO_HOME=${L.paseoHome}\nPASEO_LISTEN=127.0.0.1:${port}\nPASEO_PASSWORD=pw-${name}\nPASEO_SECRETS_DIR=${join(L.root, "secrets")}\nPASEO_BOTS_HERDR=${join(L.bin, "herdr")}\nDINOBOT_HOME=${L.root}\n`);
  writeWrappers(L);
  return I;
}
function agents(I, status) {
  writeFileSync(join(I.L.paseoHome, "agents.json"), JSON.stringify([{ id: `agent-${I.name}`, name: `Emmet-${I.name}`, provider: "optchat/x", status, cwd: "/" }]));
}
const builtOf = (I) => JSON.parse(readFileSync(join(I.L.app, "MANIFEST.json"), "utf8")).built;

describe("every command from an empty shell", () => {
  let A;
  let B;
  let tar;
  before(async () => {
    rmSync(TMP, { recursive: true, force: true });
    A = await install("a");
    B = await install("b");
    const top = `${PRODUCT_ID}-${process.platform === "darwin" ? "darwin" : "linux"}-${process.arch === "x64" ? "x64" : "arm64"}`;
    app(join(TMP, "stage", top), { version: "0.1.9", built: "new" });
    tar = join(TMP, `${top}.tar.gz`);
    spawnSync("tar", ["-czf", tar, "-C", join(TMP, "stage"), top]);
    writeFileSync(`${tar}.sha256`, `${createHash("sha256").update(readFileSync(tar)).digest("hex")}  ${top}.tar.gz\n`);
    for (const I of [A, B]) {
      const r = cmd(I, PRODUCT_ID, ["start"]);
      assert.equal(r.code, 0, r.all);
      // `start` does not wait for the daemon: it is up once its pid file is there.
      const deadline = Date.now() + 30_000;
      while (!existsSync(join(I.L.paseoHome, "paseo.pid"))) {
        assert.ok(Date.now() < deadline, "the stand-in daemon did not start");
        await new Promise((r) => setTimeout(r, 20));
      }
    }
  });
  after(() => {
    for (const I of [A, B]) if (I) cmd(I, PRODUCT_ID, ["stop"]);
    rmSync(TMP, { recursive: true, force: true });
  });

  // The same checks from an empty shell and from a shell that belongs to the other install.
  for (const [what, env] of [["an empty shell", () => empty(B)], ["another install's shell", () => shellOf(A, B)]]) {
    it(`bot-dm: this install's daemon, from ${what}`, () => {
      const dm = cmd(B, "bot-dm", [], env());
      assert.equal(dm.code, 0, dm.all);
      assert.deepEqual(JSON.parse(dm.out), ["agent-b"]);
    });

    it(`bot-restart wait-idle: idle, and waits for this install's bots, from ${what}`, () => {
      agents(A, "running");
      try {
        const r = cmd(B, "bot-restart", ["wait-idle"], env());
        assert.equal(r.code, 0, r.all);
      } finally {
        agents(A, "idle");
      }
      agents(B, "running");
      try {
        const r = cmd(B, "bot-restart", ["wait-idle"], env());
        assert.equal(r.code, 5, r.all);
        assert.match(r.out, /still busy: Emmet-b\(running\)/);
      } finally {
        agents(B, "idle");
      }
    });

    it(`bot-worker list: reads this install's herdr, from ${what}`, () => {
      assert.equal(cmd(B, "bot-worker", ["add", "wp-one", "--bot", "emmet", "--pane", "w1:p1"], env()).code, 0);
      const r = cmd(B, "bot-worker", ["list"], env());
      assert.equal(r.code, 0, r.all);
      assert.match(r.out, /"running"/);
      assert.doesNotMatch(r.out, /"unknown"/);
    });

    it(`${PRODUCT_ID} doctor: this install, its daemon answers, from ${what}`, () => {
      const r = cmd(B, PRODUCT_ID, ["doctor"], env());
      const listen = /PASEO_LISTEN=(.*)/.exec(readFileSync(B.L.envFile, "utf8"))[1];
      assert.match(r.all, new RegExp(`ok.*${listen.replaceAll(".", "\\.")}`), r.all);
      assert.ok(!r.all.includes(A.L.root), r.all);
    });
  }

  it("paseo: --host leaves the caller's settings alone; its own --home is this install", () => {
    const own = cmd(B, "paseo", ["ls", "--home", B.L.paseoHome]);
    assert.equal(own.code, 0, own.all);
    // Another home by name: that daemon, with the caller's settings and never this install's secrets.
    for (const args of [["--home", A.L.paseoHome], [`--home=${A.L.paseoHome}`]]) {
      const seen = JSON.parse(cmd(B, "paseo", ["env", "--home", A.L.paseoHome, ...args], { ...empty(B), PASEO_PASSWORD: "pw-a" }).out);
      assert.equal(seen.PASEO_PASSWORD, "pw-a");
      assert.equal(seen.PASEO_SECRETS_DIR, undefined);
    }
    // --host: refused by the stand-in (nothing there), so the caller's own address was used.
    assert.match(cmd(B, "paseo", ["ls", "--host", "127.0.0.1:1"]).all, /nothing at 127\.0\.0\.1:1/);
  });

  it("paseo with another daemon's PASEO_HOME in the shell and no --home or --host: refused, reaches neither", () => {
    const reached = (I) => (existsSync(join(I.L.paseoHome, "reached")) ? readFileSync(join(I.L.paseoHome, "reached"), "utf8") : "");
    const before = [reached(A), reached(B)];
    for (const args of [["ls"], ["delete", "x"], ["send", "x", "hi"], ["run", "--", "--home", B.L.paseoHome], ["daemon", "stop"]]) {
      const r = cmd(B, "paseo", args, shellOf(A, B));
      assert.equal(r.code, 2, `${args.join(" ")}: ${r.all}`);
      for (const I of [A, B]) assert.ok(r.all.includes(`--home "${I.L.paseoHome}"`), r.all);
    }
    assert.deepEqual([reached(A), reached(B)], before);
    for (const I of [A, B]) process.kill(JSON.parse(readFileSync(join(I.L.paseoHome, "paseo.pid"), "utf8")).pid, 0);
    // Said which one: that one.
    const own = cmd(B, "paseo", ["ls", "--home", B.L.paseoHome], shellOf(A, B));
    assert.deepEqual(JSON.parse(own.out).map((a) => a.id), ["agent-b"], own.all);
    const { PASEO_HOST: _, ...shell } = shellOf(A, B);
    const other = cmd(B, "paseo", ["ls", "--home", A.L.paseoHome], shell);
    assert.deepEqual(JSON.parse(other.out).map((a) => a.id), ["agent-a"], other.all);
  });

  it("paseo with another daemon's PASEO_HOST in the shell and no --home or --host: refused, reaches neither", () => {
    const reached = (I) => (existsSync(join(I.L.paseoHome, "reached")) ? readFileSync(join(I.L.paseoHome, "reached"), "utf8") : "");
    const before = [reached(A), reached(B)];
    const portA = JSON.parse(readFileSync(A.L.state, "utf8")).port;
    for (const PASEO_HOST of [`127.0.0.1:${portA}`, `tcp://localhost:${portA}?password=hunter2`])
      // Also next to this install's own PASEO_HOME, which the CLI alone would call ambiguous.
      for (const home of [{}, { PASEO_HOME: B.L.paseoHome }])
        for (const args of [["ls"], ["delete", "x"], ["run", "--", "--host", "x"], ["daemon", "stop"]]) {
          const r = cmd(B, "paseo", args, { ...empty(B), ...home, PASEO_HOST });
          assert.equal(r.code, 2, `${args.join(" ")}: ${r.all}`);
          assert.ok(r.all.includes('--host "$PASEO_HOST"') && r.all.includes(`--home "${B.L.paseoHome}"`), r.all);
          assert.ok(!r.all.includes("hunter2"), "a password in PASEO_HOST is not printed");
        }
    assert.deepEqual([reached(A), reached(B)], before);
    for (const I of [A, B]) process.kill(JSON.parse(readFileSync(join(I.L.paseoHome, "paseo.pid"), "utf8")).pid, 0);
    // Said which one: that one.
    const shell = { ...empty(B), PASEO_HOST: `127.0.0.1:${portA}` };
    assert.equal(cmd(B, "paseo", ["ls", "--home", B.L.paseoHome], shell).code, 0);
    assert.match(cmd(B, "paseo", ["ls", "--host", shell.PASEO_HOST], shell).all, new RegExp(`nothing at 127\\.0\\.0\\.1:${portA}`));
  });

  it("paseo: PASEO_HOST that is this install's own address is this install", () => {
    const { port } = JSON.parse(readFileSync(B.L.state, "utf8"));
    for (const PASEO_HOST of [`127.0.0.1:${port}`, `localhost:${port}`, `tcp://127.0.0.1:${port}`, String(port), ""]) {
      const r = cmd(B, "paseo", ["ls"], { ...empty(B), PASEO_HOST });
      assert.equal(r.code, 0, `${PASEO_HOST}: ${r.all}`);
      assert.deepEqual(JSON.parse(r.out).map((a) => a.id), ["agent-b"]);
    }
  });

  it("own address: loopback, the tailnet address and names for them, on this install's port only", async () => {
    const names = { "box.tail1.ts.net": "192.0.2.7", box: "127.0.1.1", other: "192.0.2.8" };
    const resolve = async (host) => {
      if (!names[host]) throw new Error("ENOTFOUND");
      return [{ address: names[host] }];
    };
    // Tailscale as a service (listens on the tailnet address), and userspace (listens on loopback).
    for (const env of [{ listen: "192.0.2.7:6767", endpoints: "192.0.2.7:6767" }, { listen: "127.0.0.1:6767", endpoints: "192.0.2.7:6767" }]) {
      for (const a of ["192.0.2.7:6767", "Box.tail1.ts.net:6767", "box:6767", "localhost:6767", "127.0.0.1:6767", "[::1]:6767", "tcp://192.0.2.7:6767?ssl=true", "6767"])
        assert.equal(await isOwnAddress(a, env, resolve), true, a);
      for (const a of ["192.0.2.7:6768", "localhost:6768", "192.0.2.8:6767", "other:6767", "nowhere:6767", "ssh://box:6767", "unix:///run/p.sock", "https://app.example/#offer=x", "box", "x"])
        assert.equal(await isOwnAddress(a, env, resolve), false, a);
    }
    assert.equal(await isOwnAddress("127.0.0.1:6767", {}, resolve), false, "no daemon.env: unknown, so refused");
  });

  it("paseo: this install's daemon from an empty shell, and when PASEO_HOME is its home by another spelling", () => {
    const link = join(TMP, "link-to-b");
    symlinkSync(B.L.root, link);
    for (const home of [undefined, "", B.L.paseoHome, `${B.L.paseoHome}/`, join(link, "paseo"), `${join(link, "paseo")}/`]) {
      const env = { ...empty(B), ...(home === undefined ? {} : { PASEO_HOME: home }) };
      const r = cmd(B, "paseo", ["ls", "-g", "--json"], env);
      assert.equal(r.code, 0, `${home}: ${r.all}`);
      assert.deepEqual(JSON.parse(r.out).map((a) => a.id), ["agent-b"]);
      // --home by that spelling is this install too: its own secrets sign in.
      if (home) assert.equal(cmd(B, "paseo", ["ls", "--home", home], { ...shellOf(A, B), PASEO_HOST: "" }).code, 0, home);
    }
  });

  it(`${PRODUCT_ID} update, then rollback: wait for this install's bots only, then restart`, () => {
    agents(B, "running");
    const busy = cmd(B, PRODUCT_ID, ["update", "--tarball", tar]);
    assert.equal(busy.code, 1, busy.all);
    assert.match(busy.all, /Emmet-b\(running\)/);
    assert.equal(builtOf(B), "old");
    agents(B, "idle");

    const up = cmd(B, PRODUCT_ID, ["update", "--tarball", tar]);
    assert.equal(up.code, 0, up.all);
    assert.equal(builtOf(B), "new");
    assert.equal(cmd(B, "bot-restart", ["wait-idle"]).code, 0, "the new version's commands too");

    const back = cmd(B, PRODUCT_ID, ["rollback"]);
    assert.equal(back.code, 0, back.all);
    assert.equal(builtOf(B), "old");
    assert.equal(cmd(B, "bot-restart", ["wait-idle"]).code, 0);
    assert.equal(builtOf(A), "old");
    assert.ok(!existsSync(join(B.home, ".paseo")), "nothing in the default paseo home");
  });

  it("a stopped daemon has no turns: wait-idle is done at once and says so", () => {
    assert.equal(cmd(B, PRODUCT_ID, ["stop"]).code, 0);
    const r = cmd(B, "bot-restart", ["wait-idle"]);
    assert.equal(r.code, 0, r.all);
    assert.equal(JSON.parse(r.out.trim().split("\n").pop()).daemon, "not running");
  });
});
