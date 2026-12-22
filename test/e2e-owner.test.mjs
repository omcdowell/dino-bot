// test/e2e-owner.sh: whatever ends an e2e script, what it started stops (DT5, 21 Dec: an
// e2e script SIGKILLed by a timeout left its daemon and herdr server running for weeks).
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = new URL("..", import.meta.url).pathname;
const TMP = join(ROOT, ".test-tmp-e2e-owner");
rmSync(TMP, { recursive: true, force: true });
mkdirSync(TMP, { recursive: true });
const started = [];
after(() => {
  for (const pid of started) {
    for (const target of [-pid, pid]) {
      try { process.kill(target, "SIGKILL"); } catch {}
    }
  }
  rmSync(TMP, { recursive: true, force: true });
});

const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return !/^\S+ \(.*\) Z/.test(readFileSync(`/proc/${pid}/stat`, "utf8"));
  } catch { return false; }
};

async function until(fn, what, ms = 20_000) {
  const end = Date.now() + ms;
  while (!fn()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

// A stand-in e2e script: it starts a "daemon" the way `--service none` does (its own session,
// so its own process group, recorded in pids.json, command line naming the temp HOME), plus a
// stranger also listed in pids.json (a recycled pid: never ours), then waits to be killed.
function startScript(name) {
  const dir = join(TMP, name);
  const home = join(dir, "home");
  mkdirSync(join(home, ".dinobot"), { recursive: true });
  const script = join(dir, "script.sh");
  writeFileSync(script, `
set -u
HERE=${JSON.stringify(ROOT)}
H=${JSON.stringify(home)}
. "$HERE/test/e2e-owner.sh"
cleanup() { echo cleanup-ran >"$H/../cleanup"; e2e_reap; }
e2e_owner_init "$H" "$H/.dinobot/pids.json" cleanup "$H/../owner.log"
setsid bash -c 'sleep 300 & wait; : '"$H/daemon" </dev/null >/dev/null 2>&1 &
D=$!
sleep 300 </dev/null >/dev/null 2>&1 &
S=$!
echo "{\\"daemon\\": $D, \\"herdr\\": $S}" >"$H/.dinobot/pids.json"
echo "$D $S" >"$H/../pids"
wait
`);
  const child = spawn("bash", [script], { detached: true, stdio: "ignore" });
  started.push(child.pid);
  return { dir, child };
}

async function pidsOf(dir) {
  await until(() => existsSync(join(dir, "pids")), "the script to start its daemon");
  const [daemon, stranger] = readFileSync(join(dir, "pids"), "utf8").trim().split(" ").map(Number);
  started.push(daemon, stranger);
  await until(() => spawnSync("pgrep", ["-g", String(daemon)]).stdout.toString().trim().split("\n").length >= 2, "the daemon's child");
  return { daemon, stranger };
}

for (const [how, kill] of [
  ["SIGKILL of the script alone (no trap runs)", (child) => process.kill(child.pid, "SIGKILL")],
  ["SIGKILL of the script's process group", (child) => process.kill(-child.pid, "SIGKILL")],
  ["SIGHUP of the script's process group (a closed pane)", (child) => process.kill(-child.pid, "SIGHUP")],
]) {
  test(`e2e-owner: ${how} stops the daemon's whole group, not a stranger`, async () => {
    const { dir, child } = startScript(how.replace(/\W+/g, "-"));
    const { daemon, stranger } = await pidsOf(dir);
    const members = spawnSync("pgrep", ["-g", String(daemon)]).stdout.toString().trim().split("\n").map(Number);
    kill(child);
    await until(() => members.every((p) => !alive(p)), `daemon group ${members} to stop`);
    // The herdr slot holds a pid whose command line does not name the temp HOME: left alone.
    assert.ok(alive(stranger) || how.includes("group"), "a process that is not this run's is never signalled");
    assert.match(readFileSync(join(dir, "owner.log"), "utf8"), new RegExp(`stopping ${daemon}\\b`));
    if (how.includes("SIGHUP")) {
      await until(() => existsSync(join(dir, "cleanup")), "the trap cleanup");
    }
  });
}
