// `dinobot update` (installer-polish): no download when up to date (the release's .sha256 is
// compared first), old -> new version, the NEW version's post-update step, and rollback when that
// step fails or the new daemon does not start. Download helpers: progress line, resume totals.
//   node --test test/update-flow.test.mjs   (temp HOMEs under ./.test-tmp-update-flow)
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import http from "node:http";
import { createHash } from "node:crypto";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { ccBotsAfterUpdate, headerTotal, progressLine } from "../lib/update.mjs";
import { layout, PRODUCT_ID } from "../lib/util.mjs";

const HERE = join(import.meta.dirname, "..");
const TMP = join(HERE, ".test-tmp-update-flow");
rmSync(TMP, { recursive: true, force: true });
mkdirSync(TMP, { recursive: true });
after(() => rmSync(TMP, { recursive: true, force: true }));
const OS = process.platform === "darwin" ? "darwin" : "linux";
const ARCH = process.arch === "x64" ? "x64" : "arm64";
const sha = (f) => createHash("sha256").update(readFileSync(f)).digest("hex");

/** An app folder: a Node that is this test's node, the real installer code at `version`; `patch` edits post-update.mjs. */
function app(dir, { version, built, patch = (s) => s }) {
  mkdirSync(join(dir, "node", "bin"), { recursive: true });
  writeFileSync(join(dir, "node", "bin", "node"), `#!/bin/sh\nexec "${process.execPath}" "$@"\n`);
  chmodSync(join(dir, "node", "bin", "node"), 0o755);
  cpSync(join(HERE, "lib"), join(dir, "installer", "lib"), { recursive: true });
  const pj = join(dir, "installer", "lib", "product.json");
  writeFileSync(pj, JSON.stringify({ ...JSON.parse(readFileSync(pj, "utf8")), version }));
  const pu = join(dir, "installer", "lib", "post-update.mjs");
  writeFileSync(pu, patch(readFileSync(pu, "utf8")));
  writeFileSync(join(dir, "MANIFEST.json"), JSON.stringify({ built }));
}

/** A release tarball (+ .sha256) of app(). */
function release(d, opts) {
  const name = `${PRODUCT_ID}-${OS}-${ARCH}`;
  app(join(d, "stage", name), opts);
  const tar = join(d, `${name}.tar.gz`);
  spawnSync("tar", ["-czf", tar, "-C", join(d, "stage"), name]);
  writeFileSync(`${tar}.sha256`, `${sha(tar)}  ${name}.tar.gz\n`);
  return tar;
}

function installed(d, { sha256 = "old" } = {}) {
  const L = layout({ HOME: join(d, "h") });
  app(L.app, { version: "0.1.8", built: "old" });
  mkdirSync(L.paseoHome, { recursive: true });
  writeFileSync(L.state, JSON.stringify({ tarballSha256: sha256, serviceMode: "none", port: 1 }));
  writeFileSync(join(L.paseoHome, "server-id"), "srv_A\n");
  writeFileSync(join(L.paseoHome, "daemon-keypair.json"), JSON.stringify({ publicKeyB64: "pub-A" }));
  writeFileSync(L.envFile, `PASEO_HOME=${L.paseoHome}\nPASEO_LISTEN=127.0.0.1:1\nPASEO_PASSWORD=pw\n`);
  return L;
}

/** update() in a child (it prints to stdout), with stand-ins for the restart. `ready`: answers of waitForReady in turn. */
function runUpdate(L, opts, { ready = [true], env = {}, daemonUp = true, idle = { code: 0 }, realWait = false, free = null, appBytes = null } = {}) {
  const code = `import { update } from ${JSON.stringify(join(HERE, "lib", "update.mjs"))};
    const answers = ${JSON.stringify(ready)}; const calls = []; let waits = 0;
    const r = await update(${JSON.stringify(L)}, ${JSON.stringify(opts)}, {
      startServices: async (_L, mode, o) => { calls.push("start " + mode + (o.restart ? " restart" : "")); return []; },
      waitForReady: async () => ({ ready: answers.length > 1 ? answers.shift() : answers[0] }),
      daemonUp: async () => ${JSON.stringify(daemonUp)},
      ${realWait ? "" : `waitIdle: async () => (waits++, ${JSON.stringify(idle)}),`}
      ${free === null ? "freeBytes: () => null," : `freeBytes: () => ${free},`}
      ${appBytes === null ? "" : `appBytes: () => ${appBytes},`}
    });
    console.log("RESULT" + JSON.stringify({ ...r, calls, waits }));`;
  const c = spawnSync(process.execPath, ["--input-type=module", "-e", code], { encoding: "utf8", env: { PATH: process.env.PATH, HOME: L.home, DINOBOT_ALLOW_UNSIGNED: "1", DINOBOT_NO_PATH_LINK: "1", ...env }, timeout: 120_000 });
  const m = /RESULT(.*)/.exec(c.stdout);
  return { r: m ? JSON.parse(m[1]) : { crashed: c.stderr }, out: c.stdout + c.stderr };
}
const builtOf = (L) => JSON.parse(readFileSync(join(L.app, "MANIFEST.json"), "utf8")).built;

describe("update: up to date without downloading", () => {
  it("the release's .sha256 is the installed one: says so with the version, copies nothing", () => {
    const d = mkdtempSync(join(TMP, "u-"));
    const tar = release(d, { version: "0.1.9", built: "new" });
    const L = installed(d, { sha256: sha(tar) });
    rmSync(tar); // only the .sha256 is left: a download would fail
    const { r, out } = runUpdate(L, { tarball: tar });
    assert.equal(r.ok, true, out);
    assert.equal(r.changed, false);
    assert.match(out, /DinoBot 0\.1\.8 is already up to date\./);
    assert.doesNotMatch(out, /download/i);
    assert.deepEqual(r.calls, [], "no restart");
  });
});

describe("update: the new version's post-update step", () => {
  it("runs with the NEW code (its own Node), then restarts; says old -> new version", () => {
    const d = mkdtempSync(join(TMP, "u-"));
    const marker = (s) => s.replace("  return { ok: true, pathLink", '  (await import("node:fs")).writeFileSync(process.env.HOME + "/new-code-ran", JSON.parse((await import("node:fs")).readFileSync(new URL("./product.json", import.meta.url), "utf8")).version);\n  return { ok: true, pathLink');
    const tar = release(d, { version: "0.1.9", built: "new", patch: marker });
    const L = installed(d);
    // An older install's wrapper exported the shared-Mac settings: the step moves them to install.env.
    const { r, out } = runUpdate(L, { tarball: tar }, { env: { DINOBOT_TAILSCALE_BIN: "/opt/ts/tailscale" } });
    assert.equal(r.ok, true, out);
    assert.equal(readFileSync(join(L.home, "new-code-ran"), "utf8"), "0.1.9", "post-update ran from the new app");
    assert.match(readFileSync(join(L.home, ".config", PRODUCT_ID, "install.env"), "utf8"), /^DINOBOT_TAILSCALE_BIN=\/opt\/ts\/tailscale$/m);
    assert.doesNotMatch(readFileSync(join(L.bin, PRODUCT_ID), "utf8"), /DINOBOT_TAILSCALE_BIN/, "no longer in the wrapper");
    assert.deepEqual(r.calls, ["start none restart"]);
    assert.match(out, /Updated DinoBot 0\.1\.8 -> 0\.1\.9 in /);
    assert.equal(builtOf(L), "new");
    assert.ok(readFileSync(join(L.bin, PRODUCT_ID), "utf8").includes(join(L.app, "installer", "lib", "cli.mjs")), "wrappers written");
    assert.equal(JSON.parse(readFileSync(L.state, "utf8")).tarballSha256, sha(tar));
  });

  it("the new step fails: the previous version is put back, nothing restarted, state unchanged", () => {
    const d = mkdtempSync(join(TMP, "u-"));
    const broken = () => 'export async function postUpdate() { return { ok: false, why: "broken on purpose" }; }\n';
    const tar = release(d, { version: "0.1.9", built: "new", patch: broken });
    const L = installed(d);
    const { r, out } = runUpdate(L, { tarball: tar });
    assert.equal(r.ok, false, out);
    assert.equal(r.rolledBack, true);
    assert.match(out, /setup step failed \(exit 1\); putting the previous version back/);
    assert.deepEqual(r.calls, [], "daemon not restarted");
    assert.equal(builtOf(L), "old");
    assert.ok(!existsSync(join(L.root, "app.new")));
    assert.equal(JSON.parse(readFileSync(L.state, "utf8")).tarballSha256, "old");
    assert.ok(readFileSync(join(L.bin, PRODUCT_ID), "utf8").includes(join(L.app, "installer", "lib", "cli.mjs")), "wrappers of the old app");
  });

  it("the new daemon does not become ready: rolled back and restarted on the previous version", () => {
    const d = mkdtempSync(join(TMP, "u-"));
    const tar = release(d, { version: "0.1.9", built: "new" });
    const L = installed(d);
    const { r, out } = runUpdate(L, { tarball: tar }, { ready: [false, true] });
    assert.equal(r.ok, false, out);
    assert.equal(r.rolledBack, true);
    assert.deepEqual(r.calls, ["start none restart", "start none restart"]);
    assert.match(out, /Rolled back; the previous version is running\./);
    assert.equal(builtOf(L), "old");
    assert.equal(JSON.parse(readFileSync(L.state, "utf8")).tarballSha256, "old");
  });

  it("a release without post-update.mjs (older): its steps run in this process", () => {
    const d = mkdtempSync(join(TMP, "u-"));
    const tar = release(d, { version: "0.1.7", built: "older" });
    rmSync(join(d, "stage"), { recursive: true });
    // Re-pack without the file.
    const name = `${PRODUCT_ID}-${OS}-${ARCH}`;
    app(join(d, "stage", name), { version: "0.1.7", built: "older" });
    rmSync(join(d, "stage", name, "installer", "lib", "post-update.mjs"));
    spawnSync("tar", ["-czf", tar, "-C", join(d, "stage"), name]);
    writeFileSync(`${tar}.sha256`, `${sha(tar)}  x\n`);
    const L = installed(d);
    const { r, out } = runUpdate(L, { tarball: tar });
    assert.equal(r.ok, true, out);
    assert.equal(builtOf(L), "older");
    assert.ok(existsSync(join(L.bin, PRODUCT_ID)));
  });
});

describe("update: over the network", () => {
  it("a connection dropped mid-download is resumed (Range), then installs", async () => {
    const d = mkdtempSync(join(TMP, "u-"));
    const tar = release(d, { version: "0.1.9", built: "new" });
    const body = readFileSync(tar);
    const log = [];
    const srv = http.createServer((req, res) => {
      const f = join(d, req.url.slice(1));
      if (!existsSync(f) || f === d) return res.writeHead(404).end();
      const data = readFileSync(f);
      const m = /bytes=(\d+)-/.exec(req.headers.range ?? "");
      const from = m ? Number(m[1]) : 0;
      log.push(`${req.url} ${req.headers.range ?? "-"}`);
      const rest = data.subarray(from);
      res.writeHead(m ? 206 : 200, { "content-length": rest.length, ...(m ? { "content-range": `bytes ${from}-${data.length - 1}/${data.length}` } : {}) });
      if (f === tar && !m) return res.write(rest.subarray(0, Math.floor(body.length / 2)), () => res.socket.destroy());
      res.end(rest);
    });
    await new Promise((r) => srv.listen(0, "127.0.0.1", r));
    const url = `http://127.0.0.1:${srv.address().port}/${tar.split("/").pop()}`;
    const L = installed(d);
    const code = `import { update } from ${JSON.stringify(join(HERE, "lib", "update.mjs"))};
      const r = await update(${JSON.stringify(L)}, { url: ${JSON.stringify(url)} }, { startServices: async () => [], waitForReady: async () => ({ ready: true }), waitIdle: async () => ({ code: 0 }) });
      console.log("RESULT" + JSON.stringify(r));`;
    const out = await new Promise((resolve) => {
      const c = spawn(process.execPath, ["--input-type=module", "-e", code], { env: { PATH: process.env.PATH, HOME: L.home, DINOBOT_ALLOW_UNSIGNED: "1", DINOBOT_NO_PATH_LINK: "1" } });
      let o = "";
      c.stdout.on("data", (b) => (o += b));
      c.stderr.on("data", (b) => (o += b));
      c.on("close", () => resolve(o));
    });
    srv.close();
    const r = JSON.parse(/RESULT(.*)/.exec(out)?.[1] ?? "{}");
    assert.equal(r.ok, true, out + log.join("\n"));
    const tries = log.filter((l) => l.startsWith(`/${tar.split("/").pop()} `));
    assert.equal(tries.length, 2, log.join("\n"));
    assert.match(tries[1], /bytes=\d+-$/);
    assert.match(out, /DinoBot 0\.1\.8: downloading the update/);
    assert.equal(builtOf(L), "new");
  });
});

describe("update: download helpers", () => {
  it("headerTotal: last response's Content-Length, or the total of a Content-Range (resumed)", () => {
    assert.equal(headerTotal("HTTP/1.1 302 Found\r\ncontent-length: 0\r\n\r\nHTTP/1.1 200 OK\r\nContent-Length: 1234\r\n\r\n"), 1234);
    assert.equal(headerTotal("HTTP/1.1 206 Partial\r\nContent-Length: 100\r\nContent-Range: bytes 900-999/1000\r\n\r\n"), 1000);
    assert.equal(headerTotal(""), null);
  });
  it("progressLine: a bar with percent and MB; MB only when the size is unknown", () => {
    assert.equal(progressLine(32 * 1048576, 128 * 1048576), `Downloading  [#####---------------]  25%  32/128 MB`);
    assert.equal(progressLine(5 * 1048576, null), "Downloading  5 MB");
  });
});

// UP2: `dinobot update` used to restart the daemon as soon as the download was in, cutting off any bot mid-turn.
describe("update: waits until no bot is mid-turn (bot-restart wait-idle), --now skips it", () => {
  /** A fake bot-restart in the install's bin: logs its argv and the installed build, says `lines` on stderr, exits `code`. */
  function fakeBotRestart(L, { code = 0, stderr = "", stdout = '{"ok":true}' } = {}) {
    mkdirSync(L.bin, { recursive: true });
    const log = join(L.home, "bot-restart.log");
    writeFileSync(
      join(L.bin, "bot-restart"),
      `#!/bin/sh\necho "$* built=$(sed 's/.*"built":"\\([^"]*\\)".*/\\1/' "${join(L.app, "MANIFEST.json")}")" >> "${log}"\n${stderr ? `echo '${stderr}' >&2\n` : ""}echo '${stdout}'\nexit ${code}\n`,
    );
    chmodSync(join(L.bin, "bot-restart"), 0o755);
    return () => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : []);
  }

  it("waits with bot-restart wait-idle BEFORE the swap and restart, shows who is busy, then updates", () => {
    const d = mkdtempSync(join(TMP, "u-"));
    const tar = release(d, { version: "0.1.9", built: "new" });
    const L = installed(d);
    const calls = fakeBotRestart(L, { stderr: "bot-restart: waiting until no bot is mid-turn; busy now: Emmet(running)" });
    const { r, out } = runUpdate(L, { tarball: tar }, { realWait: true });
    assert.equal(r.ok, true, out);
    assert.deepEqual(calls(), ["wait-idle --timeout 20m built=old"], "one shared idle check, run while the old version is still in place");
    assert.match(out, /Waiting until no bot is mid-turn, so the restart cuts no reply off \(up to 20 minutes\)/);
    assert.match(out, /update --now` restarts without waiting/);
    assert.match(out, /busy now: Emmet\(running\)/);
    assert.ok(out.indexOf("Waiting until no bot") < out.indexOf("Updated DinoBot"));
    assert.deepEqual(r.calls, ["start none restart"]);
    assert.equal(builtOf(L), "new");
    assert.match(out, /Claude Code bots run on 0\.1\.9 from their next message \(their chats are kept\)\./);
    assert.doesNotMatch(out, /terminals/, "the Agent SDK (the default) has no terminals");
  });

  it("on the TUI rollback (DINOBOT_CC_RUNTIME=tui in the daemon's env) says the terminals start again", () => {
    const d = mkdtempSync(join(TMP, "u-"));
    const tar = release(d, { version: "0.1.9", built: "new" });
    const L = installed(d);
    writeFileSync(L.envFile, readFileSync(L.envFile, "utf8") + "DINOBOT_CC_RUNTIME=tui\n");
    const { r, out } = runUpdate(L, { tarball: tar });
    assert.equal(r.ok, true, out);
    assert.match(out, /Claude Code bots start their terminals again on 0\.1\.9 as soon as each is idle \(their chats are kept\)\./);
    assert.doesNotMatch(out, /from their next message/);
  });

  it("bots stay busy (exit 5): nothing swapped or restarted, says who and how to go on", () => {
    const d = mkdtempSync(join(TMP, "u-"));
    const tar = release(d, { version: "0.1.9", built: "new" });
    const L = installed(d);
    fakeBotRestart(L, { code: 5, stdout: '{"ok":false,"error":"timed out after 1200s; still busy: Emmet(running), cc-yoda(working); nothing done"}' });
    const { r, out } = runUpdate(L, { tarball: tar }, { realWait: true });
    assert.equal(r.ok, false, out);
    assert.equal(r.busy, true);
    assert.match(out, /Bots stayed mid-turn for 20 minutes \(Emmet\(running\), cc-yoda\(working\)\)\. Run `dinobot update` again when they are done, or `dinobot update --now`\. Nothing changed\./);
    assert.deepEqual(r.calls, [], "no restart");
    assert.equal(builtOf(L), "old");
    assert.ok(!existsSync(join(L.root, "app.new")), "the unpacked update is removed");
    assert.ok(!existsSync(join(L.root, "app.old")), "nothing was swapped");
    assert.equal(JSON.parse(readFileSync(L.state, "utf8")).tarballSha256, "old");
  });

  it("refused in a bot's session (3), another restart running (4), the check failing: nothing changed, each says why", () => {
    for (const [code, want] of [[3, /inside a bot's own session.*from a terminal/], [4, /Another restart \(bot-restart\) is running/], [1, /Could not check whether a bot is mid-turn.*update --now` to restart anyway/]]) {
      const d = mkdtempSync(join(TMP, "u-"));
      const tar = release(d, { version: "0.1.9", built: "new" });
      const L = installed(d);
      const { r, out } = runUpdate(L, { tarball: tar }, { idle: { code, result: null } });
      assert.equal(r.ok, false, out);
      assert.match(out, want);
      assert.match(out, /Nothing changed\./);
      assert.deepEqual(r.calls, []);
      assert.equal(builtOf(L), "old");
    }
    // No bot-restart in the install at all: not a silent restart either.
    const d = mkdtempSync(join(TMP, "u-"));
    const tar = release(d, { version: "0.1.9", built: "new" });
    const L = installed(d);
    const { r, out } = runUpdate(L, { tarball: tar }, { realWait: true });
    assert.equal(r.idleUnknown, true, out);
    assert.match(out, /no .*bot-restart/);
    assert.deepEqual(r.calls, []);
  });

  it("--now: no wait, says a bot mid-turn is cut off; a stopped daemon needs no wait either", () => {
    const d = mkdtempSync(join(TMP, "u-"));
    const tar = release(d, { version: "0.1.9", built: "new" });
    const L = installed(d);
    const { r, out } = runUpdate(L, { tarball: tar, now: true }, { idle: { code: 5 } });
    assert.equal(r.ok, true, out);
    assert.equal(r.waits, 0);
    assert.match(out, /--now: restarting without waiting for bots; any bot mid-turn is cut off\./);
    assert.deepEqual(r.calls, ["start none restart"]);
    const d2 = mkdtempSync(join(TMP, "u-"));
    const tar2 = release(d2, { version: "0.1.9", built: "new" });
    const L2 = installed(d2);
    const down = runUpdate(L2, { tarball: tar2 }, { daemonUp: false, idle: { code: 5 } });
    assert.equal(down.r.ok, true, down.out);
    assert.equal(down.r.waits, 0);
    assert.match(down.out, /The daemon is not running, so no bot is mid-turn\./);
  });
});

// UP2: the update needs ~0.6 GB (download + unpacked app beside the current one) and never looked first.
describe("update: free disk space is checked before the download", () => {
  it("too little room: says how much is needed and what app.old would free; nothing downloaded or changed", () => {
    const d = mkdtempSync(join(TMP, "u-"));
    const tar = release(d, { version: "0.1.9", built: "new" });
    const L = installed(d);
    mkdirSync(join(L.root, "app.old"), { recursive: true });
    const { r, out } = runUpdate(L, { tarball: tar }, { free: 300 * 1048576, appBytes: 500 * 1048576 });
    assert.equal(r.ok, false, out);
    assert.deepEqual(r.noSpace, { need: 856 * 1048576, free: 300 * 1048576 });
    assert.match(out, /Not enough free disk space for the update: it needs about 856 MB in .*, and 300 MB is free\. Nothing changed\. Removing the previous version \(.*app\.old\) frees 500 MB\./);
    assert.ok(!existsSync(join(L.root, "download")), "nothing downloaded");
    assert.equal(r.waits, 0);
    assert.equal(builtOf(L), "old");
  });

  it("enough room: goes on", () => {
    const d = mkdtempSync(join(TMP, "u-"));
    const tar = release(d, { version: "0.1.9", built: "new" });
    const L = installed(d);
    const { r, out } = runUpdate(L, { tarball: tar }, { free: 900 * 1048576, appBytes: 500 * 1048576 });
    assert.equal(r.ok, true, out);
  });

  it("spaceNeeded and dirBytes", async () => {
    const { dirBytes, spaceNeeded } = await import("../lib/update.mjs");
    assert.equal(spaceNeeded(0), 256 * 1048576);
    const d = mkdtempSync(join(TMP, "sz-"));
    mkdirSync(join(d, "a", "b"), { recursive: true });
    writeFileSync(join(d, "a", "b", "f"), "x".repeat(1000));
    writeFileSync(join(d, "g"), "y".repeat(24));
    assert.equal(dirBytes(d), 1024);
    assert.equal(dirBytes(join(d, "missing")), 0);
  });
});

describe("update: the Claude Code bots line follows the runtime", () => {
  it("sdk (default, unset, unknown) vs tui (any case, spaces)", () => {
    const sdk = "Claude Code bots run on 0.2.0 from their next message (their chats are kept).";
    const tui = "Claude Code bots start their terminals again on 0.2.0 as soon as each is idle (their chats are kept).";
    for (const r of [undefined, "", "sdk", "SDK", "nonsense"]) assert.equal(ccBotsAfterUpdate("0.2.0", r), sdk, String(r));
    for (const r of ["tui", " TUI "]) assert.equal(ccBotsAfterUpdate("0.2.0", r), tui, r);
  });
});
