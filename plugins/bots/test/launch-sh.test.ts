/**
 * skills/workers/launch.sh with fake `herdr` and `bot-worker` on PATH (pi engine): what it records
 * and in which order. Each fake logs its arguments (and the time) to a file.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const LAUNCH = join(import.meta.dirname, "..", "skills", "workers", "launch.sh");

function fakeBin(dir: string, name: string, body: string) {
  const path = join(dir, name);
  writeFileSync(path, `#!/bin/sh\n${body}\n`);
  chmodSync(path, 0o755);
}

function launch(extraEnv: Record<string, string> = {}) {
  const root = mkdtempSync(join(tmpdir(), "launch-sh-"));
  const bin = join(root, "bin");
  const bots = join(root, "bots");
  const botDir = join(bots, "tmp-bot");
  const work = join(root, "work");
  const home = join(root, "home");
  for (const d of [bin, botDir, work, home]) mkdirSync(d, { recursive: true });
  const log = join(root, "calls.log");
  const session = join(root, "session.jsonl");
  // herdr: agent get fails (no live worker of that name); start/prompt succeed; the prompt is "seen".
  fakeBin(
    bin,
    "herdr",
    `printf '%s herdr %s\\n' "$(node -e 'process.stdout.write(new Date().toISOString())')" "$*" >> "${log}"
case "$1 $2" in
  "agent get") exit 1 ;;
  "workspace list") echo '{"result":{"workspaces":[]}}' ;;
  "workspace create") echo '{"result":{"workspace":{"workspace_id":"w9"},"tab":{"tab_id":"w9:t1"},"root_pane":{"pane_id":"w9:p1"}}}' ;;
  "agent start") sleep 0.2; echo '{"result":{"agent":{"agent_session":{"value":"${session}"}}}}' ;;
  "agent prompt") echo "$4" > "${session}"; echo '{}' ;;
  *) echo '{}' ;;
esac`,
  );
  fakeBin(bin, "bot-worker", `printf '%s bot-worker %s\\n' "$(node -e 'process.stdout.write(new Date().toISOString())')" "$*" >> "${log}"`);
  const brief = join(botDir, "task.md");
  writeFileSync(brief, "# task\n");
  const run = spawnSync("sh", [LAUNCH, "--engine", "pi", "tmp-bot-probe", brief, "10", work], {
    cwd: botDir,
    encoding: "utf8",
    env: {
      PATH: `${bin}:${process.env.PATH}`,
      HOME: home,
      PASEO_BOTS_ROOT: bots,
      BOT: "tmp-bot",
      WORKER_MODEL: "",
      ...extraEnv,
    },
  });
  const calls = readFileSync(log, "utf8").trim().split("\n");
  return { run, calls, root, brief, info: run.status === 0 ? JSON.parse(run.stdout) : null };
}

test("launch.sh: the start time is taken before herdr agent start and passed to bot-worker add with a launch id", () => {
  const { run, calls, info } = launch();
  assert.equal(run.status, 0, run.stderr);
  const start = calls.find((c) => c.includes(" herdr agent start "))!;
  const add = calls.find((c) => c.includes(" bot-worker add "))!;
  assert.ok(start && add, calls.join("\n"));
  const since = /--since (\S+)/.exec(add)![1]!;
  const launchId = /--launch-id (\S+)/.exec(add)![1]!;
  assert.match(launchId, /^tmp-bot-probe-[0-9a-f]{10}$/);
  assert.ok(Date.parse(since) <= Date.parse(start.split(" ")[0]!), `since ${since} not before ${start}`);
  assert.match(add, /--engine pi --session-id tmp-bot-probe-\d{8}-\d{6}/);
  assert.equal(info.launch_id, launchId);
  assert.equal(info.since, since);
});

test("launch.sh: the first prompt says how to report and how to escalate when stuck", () => {
  const { run, root } = launch();
  assert.equal(run.status, 0, run.stderr);
  const prompt = readFileSync(join(root, "session.jsonl"), "utf8");
  assert.match(prompt, /When done, report with: bot-dm tmp-bot --from worker:tmp-bot-probe --kind report --text "<one-line status; report path>"/);
  assert.match(prompt, /If you are stuck \(a decision, permission or sign-in you need, an error you cannot fix\), send: bot-dm tmp-bot --from worker:tmp-bot-probe --kind report --status blocked --text "BLOCKED: <what you need>", then wait\. Never ask a question only in your own chat\./);
});

test("launch.sh: pi workers load the bundled compact cap (skills/workers/worker-compact-cap.ts); WORKER_COMPACT_EXT= loads none", () => {
  const bundled = join(import.meta.dirname, "..", "skills", "workers", "worker-compact-cap.ts");
  const { run, calls } = launch();
  assert.equal(run.status, 0, run.stderr);
  const start = calls.find((c) => c.includes(" herdr agent start "))!;
  assert.ok(start.includes(` --extension ${bundled}`), start);
  const off = launch({ WORKER_COMPACT_EXT: "" });
  assert.equal(off.run.status, 0, off.run.stderr);
  assert.doesNotMatch(off.calls.find((c) => c.includes(" herdr agent start "))!, /--extension/);
});
