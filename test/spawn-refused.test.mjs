// The computer refuses to start one program (company-managed Mac, security software, a sandbox: "spawn EPERM").
// Node reports a missing program (ENOENT) and EACCES through the callback / 'error' event, but THROWS every other
// start error out of execFile and spawn, with a message that names no program. Real causes here, no mocked
// child_process: an argument or variable that is too long (E2BIG: thrown, as EPERM is) and a file that is not
// executable (EACCES: reported later).
//   node --test test/spawn-refused.test.mjs   (temp folders under ./.test-tmp-spawn-refused)
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { installClaudeCli } from "../lib/claude-install.mjs";
import { sudoCommand } from "../lib/cli.mjs";
import { detectTailscale } from "../lib/detect.mjs";
import { claudeCodeStatus, startClaudeCodeLogin } from "../lib/engines.mjs";
import { untarZst } from "../lib/pack-download.mjs";
import { probeUserPackages } from "../lib/pi-follow.mjs";
import { probeProviderRegistrations } from "../lib/provider-overrides.mjs";
import { launchdBootout, launchdBootstrap, startServices } from "../lib/service.mjs";
import { tailscaleSteps } from "../lib/tailscale.mjs";
import { botRestartWaitIdle, packPrevious, runPostUpdate } from "../lib/update.mjs";
import { layout, run } from "../lib/util.mjs";

const TMP = join(import.meta.dirname, "..", ".test-tmp-spawn-refused");
rmSync(TMP, { recursive: true, force: true });
mkdirSync(TMP, { recursive: true });
after(() => rmSync(TMP, { recursive: true, force: true }));

const BIG = "x".repeat(3 * 1024 * 1024); // over Linux's limit for one string and macOS's for all of them
const script = (path, text = "#!/bin/sh\nexit 0\n", mode = 0o755) => {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, text, { mode });
  return path;
};
const install = () => {
  const L = layout({ HOME: mkdtempSync(join(TMP, "h-")) });
  mkdirSync(L.bin, { recursive: true });
  return L;
};

describe("run(): never throws, also when the computer refuses to start the program", () => {
  it("the cause is real: Node throws E2BIG, naming no program", () => {
    assert.throws(() => spawn("/bin/echo", [BIG]), (e) => e.code === "E2BIG" && !e.message.includes("echo"));
  });
  it("a thrown start error resolves as a missing program does, and names the program", async () => {
    const r = await run("/bin/echo", [BIG]);
    const missing = await run("/nonexistent/program");
    assert.equal(r.code, missing.code);
    assert.notEqual(r.code, 0);
    assert.equal(r.stdout, "");
    assert.equal(r.error.code, "E2BIG");
    assert.match(r.error.message, /refused to start \/bin\/echo \(E2BIG\)/);
    assert.equal(r.stderr, r.error.message, "callers that show stderr show the reason");
  });
  it("a start error reported later (EACCES) gets the same words; missing and failing programs are as before", async () => {
    const r = await run(script(join(TMP, "noexec"), "#!/bin/sh\n", 0o644));
    assert.equal(r.error.code, "EACCES");
    assert.match(r.stderr, /refused to start .*noexec \(EACCES\)/);
    const missing = await run("/nonexistent/program");
    assert.equal(missing.error.code, "ENOENT");
    assert.equal(missing.stderr, "");
    const failed = await run("sh", ["-c", "echo why >&2; exit 7"]);
    assert.deepEqual([failed.code, failed.stderr], [7, "why\n"]);
  });
  it("a mistake in our own call is not taken for a refusal", async () => {
    await assert.rejects(run("/bin/echo", ["a\0b"]), TypeError);
  });
});

describe("the other places that start a program", () => {
  it("update: tar for unpacking and for keeping the previous version", async () => {
    const file = join(TMP, "x.tar.zst");
    writeFileSync(file, "x");
    const un = await untarZst(file, BIG);
    assert.notEqual(un.code, 0);
    assert.match(un.stderr, /refused to start tar/);
    const kept = await packPrevious(install(), `/${BIG}`, {});
    assert.equal(kept.ok, false);
    assert.match(kept.why, /refused to start tar/);
  });
  it("update and rollback: the idle check and the new version's step", async () => {
    const L = install();
    const bin = script(join(L.bin, "bot-restart"));
    const w = await botRestartWaitIdle(L, { BIG });
    assert.equal(w.code, 127);
    assert.ok(w.why.includes(`refused to start ${bin}`), w.why);
    script(L.node);
    script(join(L.app, "installer", "lib", "post-update.mjs"), "");
    const p = await runPostUpdate(L, { BIG });
    assert.equal(p.ok, false);
    assert.ok(p.why.includes(`refused to start ${L.node}`), p.why);
  });
  it("setup: pi's package probes answer with the reason (they promise never to throw)", async () => {
    const L = install();
    mkdirSync(join(L.app, "pi"), { recursive: true });
    const follow = await probeUserPackages(L, BIG, { node: "/bin/echo" });
    assert.match(follow.errors[0], /refused to start \/bin\/echo/);
    const own = await probeProviderRegistrations({ ...L, piAgentDir: BIG }, { node: "/bin/echo" });
    assert.match(own.errors[0], /refused to start \/bin\/echo/);
  });
  it("Claude Code: status, login, installer; dinobot sudo", async () => {
    const env = { HOME: TMP, PATH: "/usr/bin:/bin", BIG };
    const st = await claudeCodeStatus(env, { bin: "/bin/echo" });
    assert.equal(st.installed, true);
    assert.match(st.error, /refused to start \/bin\/echo/);
    const login = startClaudeCodeLogin(env, { bin: "/bin/echo" });
    await new Promise((r) => setImmediate(r));
    assert.equal(login.session.state, "error");
    assert.match(login.session.error, /refused to start \/bin\/echo/);
    const inst = await installClaudeCli(env, { find: () => null }).promise;
    assert.match(inst.error, /refused to start bash/);
    const L = install();
    script(join(L.bin, "paseo"));
    assert.equal(await sudoCommand(L, [BIG]), 1);
  });
});

describe("starting the daemon", () => {
  it("no service manager: the daemon refused (thrown or reported later) stops the start and names it", async () => {
    const L = install();
    script(join(L.bin, "paseo"));
    writeFileSync(L.envFile, `BIG=${BIG}\n`);
    await assert.rejects(startServices(L, "none", { herdr: false }), (e) => e.message.includes(`refused to start ${join(L.bin, "paseo")}`));
    writeFileSync(L.envFile, "");
    rmSync(join(L.bin, "paseo")); // a new file: the mode applies only when it is created
    script(join(L.bin, "paseo"), "#!/bin/sh\n", 0o644);
    await assert.rejects(startServices(L, "none", { herdr: false }), (e) => e.message.includes(join(L.bin, "paseo")));
  });
  it("only herdr refused: the daemon runs, its pid is kept, a note says what is off", async () => {
    const L = install();
    script(join(L.bin, "paseo"));
    script(join(L.bin, "herdr"), "#!/bin/sh\n", 0o644);
    const notes = await startServices(L, "none", { herdr: true });
    const pids = JSON.parse(readFileSync(join(L.root, "pids.json"), "utf8"));
    assert.ok(pids.daemon > 0);
    assert.equal(pids.herdr, undefined);
    assert.ok(notes.some((n) => n.includes(join(L.bin, "herdr"))), notes.join("\n"));
  });
  it("launchctl refused: said at once, not retried for 45 s", async () => {
    const exec = () => run("/bin/echo", [BIG]);
    const sleep = () => assert.fail("retried");
    await assert.rejects(launchdBootstrap(501, "x", "/p", { exec, sleep }), /refused to start/);
    await assert.rejects(launchdBootout(501, "x", { exec, sleep }), /refused to start/);
  });
});

describe("Tailscale installed but refused", () => {
  const noAddress = { HOME: TMP, PATH: "/usr/bin:/bin" };
  for (const [name, env, mode] of [
    ["thrown", { DINOBOT_TAILSCALE_SOCKET: BIG }, 0o755],
    ["reported later", {}, 0o644],
  ])
    it(`${name}: says it is blocked, not "install" or "log in"`, async () => {
      const bin = script(join(TMP, `tailscale-${mode}`), "#!/bin/sh\n", mode);
      const t = await detectTailscale({ env: { ...noAddress, ...env }, bins: [bin] });
      assert.deepEqual([t.installed, t.running, t.state], [true, false, "Blocked"]);
      for (const o of [{ os: "darwin" }, { os: "linux", waiting: true }, { os: "linux", wsl: { version: 2, systemd: true } }]) {
        const text = tailscaleSteps(t, o).join("\n");
        assert.ok(text.includes(`refused to start ${bin}`), text);
        assert.doesNotMatch(text, /install\.sh|install Tailscale, open|not logged in|tailscale up/);
      }
    });
  it("one refused, another answers: that one is used", async () => {
    const bad = script(join(TMP, "ts-bad"), "#!/bin/sh\n", 0o644);
    const good = script(join(TMP, "ts-good"), `#!/bin/sh\necho '{"BackendState":"Running","Self":{"TailscaleIPs":["192.0.2.7"]}}'\n`);
    const t = await detectTailscale({ env: noAddress, bins: [bad, good] });
    assert.deepEqual([t.running, t.ip], [true, "192.0.2.7"]);
  });
});
