/**
 * skills/workers/launch.sh with fake `herdr` and `bot-worker` on PATH (pi engine): what it records
 * and in which order. Each fake logs its arguments (and the time) to a file.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const LAUNCH = join(import.meta.dirname, "..", "skills", "workers", "launch.sh");

function fakeBin(dir: string, name: string, body: string) {
  const path = join(dir, name);
  writeFileSync(path, `#!/bin/sh\n${body}\n`);
  chmodSync(path, 0o755);
}

function launch(extraEnv: Record<string, string> = {}, engine = "pi") {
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
  "agent start")
    sleep 0.2
    # agy: write the log line agy writes when it creates a conversation to its --log-file.
    lf=""; prev=""; for a in "$@"; do [ "$prev" = --log-file ] && lf=$a; prev=$a; done
    [ -z "$lf" ] || echo 'I1204 01:29:31.297616 1 server.go:1255] Created conversation 19643edd-7aff-4196-8121-def1ed298545 (backend=X)' >> "$lf"
    echo '{"result":{"agent":{"agent_session":{"value":"${session}"}}}}' ;;
  "agent prompt") echo "$4" > "${session}"; echo '{}' ;;
  "pane read") printf '%s\n' "\${FAKE_AGY_SCREEN:-? for shortcuts}" ;;
  *) echo '{}' ;;
esac`,
  );
  fakeBin(bin, "agy", "exit 0");
  fakeBin(bin, "bot-worker", `printf '%s bot-worker %s\\n' "$(node -e 'process.stdout.write(new Date().toISOString())')" "$*" >> "${log}"`);
  const brief = join(botDir, "task.md");
  writeFileSync(brief, "# task\n");
  const run = spawnSync("sh", [LAUNCH, "--engine", engine, "tmp-bot-probe", brief, "10", work], {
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
  const calls = existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : [];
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
  assert.match(add, / --minutes 10( |$)/);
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

test("launch.sh --engine agy: agy TUI via herdr's agy kind, gemini-4-neon thinking high, approve-all, conversation id recorded", () => {
  const { run, calls, root, brief, info } = launch({}, "agy");
  assert.equal(run.status, 0, run.stderr);
  const path = calls.find((c) => c.includes(" herdr pane run ") && c.includes("PATH="))!;
  assert.ok(path && path.includes("$HOME/.local/bin"), calls.join("\n"));
  const start = calls.find((c) => c.includes(" herdr agent start "))!;
  assert.match(start, /--kind agy --pane w9:p1 --timeout 60000 -- --model gemini-4-neon-high --dangerously-skip-permissions --log-file \S+task\.agy\/agy\.log/);
  const add = calls.find((c) => c.includes(" bot-worker add "))!;
  assert.match(add, /--engine agy --session-id 19643edd-7aff-4196-8121-def1ed298545/);
  assert.doesNotMatch(add, /--session \//, "agy has no session file");
  assert.equal(info.engine, "agy");
  assert.equal(info.model, "gemini-4-neon-high");
  assert.equal(info.effort, "high");
  assert.equal(info.session_id, "19643edd-7aff-4196-8121-def1ed298545");
  assert.equal(info.session_file, "");
  assert.equal(info.agy_dir, brief.replace(/\.md$/, ".agy"));
  assert.deepEqual(JSON.parse(readFileSync(brief.replace(/\.md$/, ".launch.json"), "utf8")), info);
  // Same first prompt as pi and cc.
  const prompt = readFileSync(join(root, "session.jsonl"), "utf8");
  assert.match(prompt, /When done, report with: bot-dm tmp-bot --from worker:tmp-bot-probe --kind report --text/);
  assert.match(prompt, /--status blocked --text "BLOCKED: <what you need>", then wait\./);
});

test("launch.sh --engine agy: AGY_WORKER_MODEL / an agy worker model with :effort; non-agy models fall back to gemini-4-neon", () => {
  const own = launch({ AGY_WORKER_MODEL: "gemini-4-carbon:medium" }, "agy");
  assert.equal(own.run.status, 0, own.run.stderr);
  assert.match(own.calls.find((c) => c.includes(" herdr agent start "))!, /-- --model gemini-4-carbon-medium --dangerously-skip-permissions /);
  const picked = launch({ WORKER_MODEL: "agy/gemini-4-hydrogen:xhigh" }, "agy");
  assert.match(picked.calls.find((c) => c.includes(" herdr agent start "))!, /-- --model gemini-4-hydrogen-xhigh --dangerously-skip-permissions /);
  const other = launch({ WORKER_MODEL: "openai/gpt-x" }, "agy");
  assert.equal(other.run.status, 0, other.run.stderr);
  assert.match(other.calls.find((c) => c.includes(" herdr agent start "))!, /-- --model gemini-4-neon-high --dangerously-skip-permissions /);
  const slug = launch({ AGY_WORKER_MODEL: "gemini-4-neon-low" }, "agy");
  assert.match(slug.calls.find((c) => c.includes(" herdr agent start "))!, /-- --model gemini-4-neon-low --dangerously-skip-permissions /);
  assert.equal(slug.info.effort, "low");
  const bad = launch({ AGY_WORKER_EFFORT: "turbo" }, "agy");
  assert.equal(bad.run.status, 1);
});

test("launch.sh: an unknown engine is a usage error", () => {
  const { run } = launch({}, "gemini");
  assert.equal(run.status, 2);
  assert.match(run.stderr, /engine must be pi, cc or agy/);
});

test("launch.sh --engine agy: agy's first-run terms screen stops the launch before any prompt is typed", () => {
  const { run, calls } = launch({ FAKE_AGY_SCREEN: "Terms of Service & Data Use\n  > [ ] Yes, I agree" }, "agy");
  assert.equal(run.status, 1);
  assert.match(run.stderr, /Terms of Service & Data Use screen/);
  assert.ok(!calls.some((c) => c.includes(" herdr agent prompt ") || c.includes("send-keys")), calls.join("\n"));
});
