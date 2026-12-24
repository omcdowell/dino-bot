// Our own time limit on systemctl against the time systemd gives a unit to stop: a daemon that uses all of its stop
// time must not read as a failed restart (update would then put the old version back), and a call that did reach our
// limit must say so. Real run() and a stand-in systemctl; 1 s in the unit's world is 50 ms here.
//   node --test test/service-time-limit.test.mjs   (temp folders under ./.test-tmp-service-time-limit)
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { after, before, describe, it } from "node:test";
import { startServices, stopServices, systemdUnits, uninstallServices } from "../lib/service.mjs";
import { restartDaemon } from "../lib/update.mjs";
import { layout, run } from "../lib/util.mjs";

const TMP = join(import.meta.dirname, "..", ".test-tmp-service-time-limit");
rmSync(TMP, { recursive: true, force: true });
mkdirSync(TMP, { recursive: true });
after(() => rmSync(TMP, { recursive: true, force: true }));

const install = () => {
  const L = layout({ HOME: mkdtempSync(join(TMP, "h-")) });
  mkdirSync(L.bin, { recursive: true });
  return L;
};
const unitStop = (L) => Number(/^TimeoutStopSec=(\d+)$/m.exec(systemdUnits(L)["dinobot.service"])[1]);

describe("run(): our own time limit is named", () => {
  it("nothing on stderr: the reason is the time limit", async () => {
    const r = await run("sleep", ["30"], { timeout: 200 });
    assert.equal(r.code, 1);
    assert.equal(r.stderr, "sleep did not finish within 0.2 s");
    assert.equal(r.error.message, r.stderr);
  });
  it("what the program said itself is kept, the time limit is the last line", async () => {
    const r = await run("sh", ["-c", "echo busy >&2; exec sleep 30"], { timeout: 1000 });
    assert.equal(r.stderr, "busy\nsh did not finish within 1 s");
  });
  it("other ways to end early are not called a time limit", async () => {
    const killed = await run("sh", ["-c", "kill -TERM $$"]);
    const tooMuch = await run("sh", ["-c", "echo 0123456789"], { maxBuffer: 4 });
    for (const r of [killed, tooMuch]) {
      assert.notEqual(r.code, 0);
      assert.doesNotMatch(r.stderr + r.error.message, /did not finish/);
    }
  });
});

describe("systemctl waits for a daemon that uses all of its stop time", () => {
  // First on PATH, so nothing here can reach the real systemctl or loginctl.
  const bin = join(TMP, "bin");
  const PATH = process.env.PATH;
  before(() => {
    mkdirSync(bin);
    writeFileSync(join(bin, "systemctl"), '#!/bin/sh\ncase " $* " in *" restart "*|*" stop "*|*" disable "*) exec sleep "$SLOW";; esac\n', { mode: 0o755 });
    writeFileSync(join(bin, "loginctl"), "#!/bin/sh\necho Linger=yes\n", { mode: 0o755 });
    process.env.PATH = `${bin}${delimiter}${PATH}`;
  });
  after(() => {
    process.env.PATH = PATH;
    delete process.env.SLOW;
  });
  /** run() with the caller's own limits scaled down; keeps the results and the limits asked for. */
  const scaled = (scale) => {
    const calls = [];
    const exec = async (cmd, args, opts = {}) => {
      const r = await run(cmd, args, opts.timeout ? { ...opts, timeout: opts.timeout * scale } : opts);
      calls.push({ line: [cmd, ...args].join(" "), limit: opts.timeout, code: r.code });
      return r;
    };
    return { calls, exec, start: (L, mode, o) => startServices(L, mode, { ...o, exec }) };
  };
  const SCALE = 1 / 20;
  const slow = (L) => (process.env.SLOW = String((unitStop(L) + 4) * SCALE)); // the whole stop time, then the start

  it("restart: not a failure (an update keeps the new version)", async () => {
    const L = install();
    slow(L);
    assert.equal(await restartDaemon(scaled(SCALE).start, L, "systemd"), null);
  });
  it("stop and uninstall: not cut off", async () => {
    const L = install();
    slow(L);
    const s = scaled(SCALE);
    await Promise.all([stopServices(L, "systemd", { exec: s.exec }), uninstallServices(L, "systemd", { exec: s.exec })]);
    const waited = s.calls.filter((c) => / (stop|disable) /.test(c.line));
    assert.deepEqual(waited.map((c) => c.code), [0, 0]);
    // These two also stop herdr, whose unit sets no limit of its own: systemd's default (90 s) applies.
    assert.doesNotMatch(systemdUnits(L)["dinobot-herdr.service"], /TimeoutStopSec/);
    for (const c of waited) assert.ok(c.limit > 90_000, `${c.line}: ${c.limit}`);
  });
  it("a restart that does reach the limit says so", async () => {
    const L = install();
    process.env.SLOW = "30";
    const why = await restartDaemon(scaled(1 / 200).start, L, "systemd");
    assert.match(why, /restart dinobot\.service failed: systemctl did not finish within [\d.]+ s$/);
  });
});
