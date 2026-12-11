// `dinobot sudo -- <command>` hands everything to the installed `paseo sudo` with the daemon's home;
// the command's own flags are not read by dinobot.
//   node --test test/sudo-command.test.mjs   (temp DINOBOT_HOME under ./.test-tmp-sudo-command)
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { chmodSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { after, describe, it } from "node:test";
import { sudoCommand } from "../lib/cli.mjs";

const TMP = resolve(".test-tmp-sudo-command");
rmSync(TMP, { recursive: true, force: true });
mkdirSync(TMP, { recursive: true });
after(() => rmSync(TMP, { recursive: true, force: true }));

const L = { bin: "/opt/dino/bin", paseoHome: "/opt/dino/paseo" };

function fakeRun(exit) {
  const calls = [];
  const run = (file, args, options) => {
    calls.push({ file, args, stdio: options.stdio });
    const child = new EventEmitter();
    queueMicrotask(() => child.emit(...exit));
    return child;
  };
  return { run, calls };
}

describe("dinobot sudo", () => {
  it("runs paseo sudo with the daemon home, the user's arguments untouched, on the terminal", async () => {
    const { run, calls } = fakeRun(["exit", 3, null]);
    const rest = ["--reason", "restart", "--", "ls", "-la", "--help"];
    assert.equal(await sudoCommand(L, rest, { run }), 3);
    assert.deepEqual(calls, [
      {
        file: "/opt/dino/bin/paseo",
        args: ["sudo", "--home", "/opt/dino/paseo", ...rest],
        stdio: "inherit",
      },
    ]);
  });

  it("fails cleanly when paseo cannot start or is killed", async () => {
    assert.equal(await sudoCommand(L, ["--", "id"], { run: fakeRun(["error", new Error("ENOENT")]).run }), 1);
    assert.equal(await sudoCommand(L, ["--", "id"], { run: fakeRun(["exit", null, "SIGTERM"]).run }), 128);
  });

  it("is reached from the command line before dinobot parses any flag", () => {
    const root = join(TMP, "dino");
    mkdirSync(join(root, "bin"), { recursive: true });
    const seen = join(TMP, "seen.json");
    const paseo = join(root, "bin", "paseo");
    writeFileSync(
      paseo,
      `#!/usr/bin/env node\nrequire("node:fs").writeFileSync(${JSON.stringify(seen)}, JSON.stringify(process.argv.slice(2)));\nprocess.exit(7);\n`,
    );
    chmodSync(paseo, 0o755);
    const result = spawnSync(process.execPath, ["lib/cli.mjs", "sudo", "--", "id", "-u", "--help"], {
      env: { ...process.env, HOME: TMP, DINOBOT_HOME: root },
      encoding: "utf8",
    });
    assert.equal(result.status, 7, result.stderr);
    assert.deepEqual(JSON.parse(readFileSync(seen, "utf8")), [
      "sudo",
      "--home",
      join(root, "paseo"),
      "--",
      "id",
      "-u",
      "--help",
    ]);
  });
});
