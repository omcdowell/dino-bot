/**
 * skills/workers/launch.sh with fake `herdr` and `bot-worker` on PATH (pi engine): what it records
 * and in which order. Each fake logs its arguments (and the time) to a file.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const LAUNCH = join(import.meta.dirname, "..", "skills", "workers", "launch.sh");

function fakeBin(dir: string, name: string, body: string) {
  const path = join(dir, name);
  writeFileSync(path, `#!/bin/sh\n${body}\n`);
  chmodSync(path, 0o755);
}

function putRules(bots: string, bot: string, { rules, stray }: { rules?: string; stray?: string }) {
  const put = (dir: string, text: string) => {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, ".worker-rules.md"), text);
  };
  if (rules !== undefined) put(join(bots, bot), rules);
  if (stray !== undefined) for (const dir of [bots, join(bots, "other-bot")]) put(dir, stray);
}

/** rules: the text of the bot's own .worker-rules.md (absent: no file); stray: the same file where it must not count (the bots root, another bot); elsewhere: run from a folder that is no bot's, without PASEO_BOTS_ROOT; shell: what runs launch.sh. */
function launch(extraEnv: Record<string, string> = {}, engine = "pi", opts: { rules?: string; stray?: string; elsewhere?: boolean; shell?: string } = {}) {
  const root = mkdtempSync(join(tmpdir(), "launch-sh-"));
  const bin = join(root, "bin");
  const home = join(root, "home");
  const bots = opts.elsewhere ? join(home, ".dinobot", "data", "bots") : join(root, "bots");
  const botDir = join(bots, "tmp-bot");
  const work = join(root, "work");
  for (const d of [bin, botDir, work, home]) mkdirSync(d, { recursive: true });
  putRules(bots, "tmp-bot", opts);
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
  fakeBin(bin, "codex", "exit 0");
  fakeBin(bin, "bot-worker", `printf '%s bot-worker %s\\n' "$(node -e 'process.stdout.write(new Date().toISOString())')" "$*" >> "${log}"`);
  const brief = join(botDir, "task.md");
  writeFileSync(brief, "# task\n");
  const run = spawnSync(opts.shell ?? "sh", [LAUNCH, "--engine", engine, "tmp-bot-probe", brief, "10", work], {
    cwd: opts.elsewhere ? work : botDir,
    encoding: "utf8",
    env: {
      PATH: `${bin}:${process.env.PATH}`,
      HOME: home,
      ...(opts.elsewhere ? {} : { PASEO_BOTS_ROOT: bots }),
      BOT: "tmp-bot",
      WORKER_MODEL: "",
      ...extraEnv,
    },
  });
  const calls = existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : [];
  return { run, calls, root, bots, brief, info: run.status === 0 ? JSON.parse(run.stdout) : null };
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
  assert.match(run.stderr, /engine must be pi, cc, agy or codex/);
});

test("launch.sh --engine agy: agy's first-run terms screen stops the launch before any prompt is typed", () => {
  const { run, calls } = launch({ FAKE_AGY_SCREEN: "Terms of Service & Data Use\n  > [ ] Yes, I agree" }, "agy");
  assert.equal(run.status, 1);
  assert.match(run.stderr, /Terms of Service & Data Use screen/);
  assert.ok(!calls.some((c) => c.includes(" herdr agent prompt ") || c.includes("send-keys")), calls.join("\n"));
});

// 2026-12-11 (two workers seen in use): a Claude Code bot's shell has its own CLAUDE_CONFIG_DIR, which the
// worker's pane does not get (no DINOBOT_CLAUDE_CONFIG_DIR / CC_WORKER_CONFIG_DIR): the worker wrote its transcript
// under ~/.claude while launch.sh recorded a path under the bot's config dir that never existed, so neither the
// stall check nor the background-job check ever read it.
test("launch.sh --engine cc: records the transcript Claude Code really writes, not one under the launching bot's config dir", () => {
  const root = mkdtempSync(join(tmpdir(), "launch-sh-cc-"));
  const [bin, bots, work, home] = ["bin", "bots", "work", "home"].map((d) => join(root, d));
  const botDir = join(bots, "tmp-bot");
  for (const d of [bin, botDir, work, home]) mkdirSync(d, { recursive: true });
  const log = join(root, "calls.log");
  const slug = work.replace(/[^A-Za-z0-9]/g, "-");
  // herdr: Claude Code agents have no agent_session; the prompt makes "claude" write <HOME>/.claude/projects/<slug>/<id>.jsonl.
  fakeBin(
    bin,
    "herdr",
    `printf '%s\\n' "$*" >> "${log}"
case "$1 $2" in
  "agent get") exit 1 ;;
  "workspace list") echo '{"result":{"workspaces":[]}}' ;;
  "workspace create") echo '{"result":{"workspace":{"workspace_id":"w9"},"tab":{"tab_id":"w9:t1"},"root_pane":{"pane_id":"w9:p1"}}}' ;;
  "agent start")
    prev=""; for a in "$@"; do [ "$prev" = --session-id ] && echo "$a" > "${root}/sid"; prev=$a; done
    echo '{"result":{"agent":{"agent_session":null}}}' ;;
  "agent prompt")
    mkdir -p "${home}/.claude/projects/${slug}"
    echo "$4" > "${home}/.claude/projects/${slug}/$(cat "${root}/sid").jsonl"; echo '{}' ;;
  *) echo '{}' ;;
esac`,
  );
  fakeBin(bin, "claude", "exit 0");
  fakeBin(bin, "bot-worker", `printf '%s\\n' "bot-worker $*" >> "${log}"`);
  const brief = join(botDir, "task.md");
  writeFileSync(brief, "# task\n");
  const botConfig = join(root, "bot-claude-config");
  mkdirSync(botConfig);
  const run = spawnSync("sh", [LAUNCH, "--engine", "cc", "tmp-bot-cc", brief, "240", work], {
    cwd: botDir,
    encoding: "utf8",
    env: { PATH: `${bin}:${process.env.PATH}`, HOME: home, PASEO_BOTS_ROOT: bots, BOT: "tmp-bot", WORKER_MODEL: "", CLAUDE_CONFIG_DIR: botConfig },
  });
  assert.equal(run.status, 0, run.stderr);
  const sid = readFileSync(join(root, "sid"), "utf8").trim();
  const expected = join(home, ".claude", "projects", slug, `${sid}.jsonl`);
  const add = readFileSync(log, "utf8").split("\n").find((l) => l.startsWith("bot-worker add "))!;
  assert.match(add, new RegExp(` --session ${expected.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} `));
  assert.equal(JSON.parse(run.stdout).session_file, expected);
});

// 2026-12-11 (scheduled runs waited out their whole time limit): Claude Code names its project folder after the REAL
// cwd, so a worker started in a folder reached through a symlink (~/bots -> data/bots since the data migration) wrote
// its transcript under the real path's slug, and the path built from the cwd as given never existed.
test("launch.sh --engine cc: finds the transcript by session id when the cwd is reached through a symlink", () => {
  const root = mkdtempSync(join(tmpdir(), "launch-sh-cc-link-"));
  const [bin, bots, real, home] = ["bin", "bots", "data/work", "home"].map((d) => join(root, d));
  const botDir = join(bots, "tmp-bot");
  for (const d of [bin, botDir, real, home]) mkdirSync(d, { recursive: true });
  const work = join(root, "link-work");
  symlinkSync(real, work);
  const log = join(root, "calls.log");
  const realSlug = realpathSync(real).replace(/[^A-Za-z0-9]/g, "-");
  assert.notEqual(realSlug, work.replace(/[^A-Za-z0-9]/g, "-"));
  fakeBin(
    bin,
    "herdr",
    `printf '%s\\n' "$*" >> "${log}"
case "$1 $2" in
  "agent get") exit 1 ;;
  "workspace list") echo '{"result":{"workspaces":[]}}' ;;
  "workspace create") echo '{"result":{"workspace":{"workspace_id":"w9"},"tab":{"tab_id":"w9:t1"},"root_pane":{"pane_id":"w9:p1"}}}' ;;
  "agent start")
    prev=""; for a in "$@"; do [ "$prev" = --session-id ] && echo "$a" > "${root}/sid"; prev=$a; done
    echo '{"result":{"agent":{"agent_session":null}}}' ;;
  "agent prompt")
    mkdir -p "${home}/.claude/projects/${realSlug}"
    echo "$4" > "${home}/.claude/projects/${realSlug}/$(cat "${root}/sid").jsonl"; echo '{}' ;;
  *) echo '{}' ;;
esac`,
  );
  fakeBin(bin, "claude", "exit 0");
  fakeBin(bin, "bot-worker", `printf '%s\\n' "bot-worker $*" >> "${log}"`);
  const brief = join(botDir, "task.md");
  writeFileSync(brief, "# task\n");
  const run = spawnSync("sh", [LAUNCH, "--engine", "cc", "tmp-bot-cc", brief, "240", work], {
    cwd: botDir,
    encoding: "utf8",
    env: { PATH: `${bin}:${process.env.PATH}`, HOME: home, PASEO_BOTS_ROOT: bots, BOT: "tmp-bot", WORKER_MODEL: "" },
  });
  assert.equal(run.status, 0, run.stderr);
  const sid = readFileSync(join(root, "sid"), "utf8").trim();
  assert.equal(JSON.parse(run.stdout).session_file, join(home, ".claude", "projects", realSlug, `${sid}.jsonl`));
});

// 2026-12-11: every Claude Code launch into a new folder printed herdr's `agent_not_ready` ("blocked during startup")
// error: Claude Code stops at its folder trust question, herdr calls that blocked, and `agent start` fails at once.
// launch-cc.sh answered it, but the error JSON went to the console, so the bot took the launch for failed and prompted
// the worker by hand. launch.sh now waits for the agent itself (herdr agent get), answers the known start-up
// questions by where the cursor is, and only then sends the first prompt; never ready: exit 1, tab left open.
// Fake herdr: state files in <root>/st: status (blocked|idle|unknown|gone), cursor (0 = "No, exit", 1 = "Yes").
function launchCc(scenario: { status: string; cursor?: number; screen?: string; unknownPolls?: number; startError?: string; promptStall?: "arrived" | "lost"; rules?: string; stray?: string; shell?: string }, extraEnv: Record<string, string> = {}) {
  const root = mkdtempSync(join(tmpdir(), "launch-sh-ready-"));
  const [bin, bots, work, home, st] = ["bin", "bots", "work", "home", "st"].map((d) => join(root, d));
  const botDir = join(bots, "test-bot");
  for (const d of [bin, botDir, work, home, st]) mkdirSync(d, { recursive: true });
  putRules(bots, "test-bot", scenario);
  const log = join(root, "calls.log");
  const slug = work.replace(/[^A-Za-z0-9]/g, "-");
  writeFileSync(join(st, "status"), scenario.status);
  writeFileSync(join(st, "cursor"), String(scenario.cursor ?? 0));
  writeFileSync(join(st, "polls"), String(scenario.unknownPolls ?? 0));
  writeFileSync(join(st, "screen"), scenario.screen ?? "");
  const startErr = scenario.startError ?? '{"error":{"code":"agent_not_ready","message":"agent test-worker is blocked during startup and is not ready for prompts"},"id":"cli:agent:start"}';
  fakeBin(
    bin,
    "herdr",
    `printf '%s\\n' "$*" >> "${log}"
st="${st}"
case "$1 $2" in
  "agent get")
    [ -f "$st/started" ] || exit 1
    s=$(cat "$st/status")
    [ "$s" != gone ] || { echo '{"error":{"code":"agent_not_found"}}' >&2; exit 1; }
    if [ "$s" = unknown ]; then n=$(cat "$st/polls"); if [ "$n" -gt 0 ]; then echo $((n - 1)) > "$st/polls"; else s=idle; echo idle > "$st/status"; fi; fi
    echo "{\\"result\\":{\\"agent\\":{\\"agent_status\\":\\"$s\\",\\"agent_session\\":null}}}" ;;
  "workspace list") echo '{"result":{"workspaces":[]}}' ;;
  "workspace create") echo '{"result":{"workspace":{"workspace_id":"w1"},"tab":{"tab_id":"w1:t1"},"root_pane":{"pane_id":"w1:p1"}}}' ;;
  "agent start")
    touch "$st/started"
    prev=""; for a in "$@"; do [ "$prev" = --session-id ] && echo "$a" > "$st/sid"; prev=$a; done
    if [ "$(cat "$st/status")" = idle ]; then echo '{"result":{"agent":{"agent_session":null}}}'; else echo '${startErr}' >&2; exit 1; fi ;;
  "pane read")
    if [ -s "$st/screen" ]; then cat "$st/screen"; exit 0; fi
    if [ "$(cat "$st/status")" = blocked ]; then
      c=$(cat "$st/cursor")
      echo " Accessing workspace:"; echo " Quick safety check: Is this a project you created or one you trust?"
      if [ "$c" = 0 ]; then echo " ❯ No, exit"; echo "   Yes, I trust this folder"; else echo "   No, exit"; echo " ❯ Yes, I trust this folder"; fi
      echo " Enter to confirm · Esc to cancel"
    else echo "❯ "; fi ;;
  "pane send-keys")
    shift 3
    for k in "$@"; do
      case $k in
        down) echo 1 > "$st/cursor" ;;
        up) echo 0 > "$st/cursor" ;;
        enter) if [ "$(cat "$st/cursor")" = 1 ]; then echo idle > "$st/status"; else echo gone > "$st/status"; fi ;;
      esac
    done ;;
  "agent prompt")
    if [ "${scenario.promptStall ?? ""}" != lost ]; then
      mkdir -p "${home}/.claude/projects/${slug}"
      echo "$4" > "${home}/.claude/projects/${slug}/$(cat "$st/sid").jsonl"
    fi
    if [ -n "${scenario.promptStall ?? ""}" ]; then echo '{"error":{"code":"agent_prompt_stalled","message":"no working state within 5000 ms"}}' >&2; exit 1; fi
    echo '{}' ;;
  *) echo '{}' ;;
esac`,
  );
  fakeBin(bin, "claude", "exit 0");
  fakeBin(bin, "bot-worker", `printf '%s\\n' "bot-worker $*" >> "${log}"`);
  const brief = join(botDir, "task.md");
  writeFileSync(brief, "# task\n");
  const run = spawnSync(scenario.shell ?? "sh", [LAUNCH, "--engine", "cc", "test-worker", brief, "30", work], {
    cwd: botDir,
    encoding: "utf8",
    env: { PATH: `${bin}:${process.env.PATH}`, HOME: home, PASEO_BOTS_ROOT: bots, BOT: "test-bot", WORKER_MODEL: "", LAUNCH_READY_POLL: "0.1", ...extraEnv },
  });
  const calls = existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : [];
  return { run, calls, st, bots };
}

test("launch.sh --engine cc: Claude Code's folder trust question is answered Yes by cursor, then the first prompt goes in; no herdr error on the console", () => {
  const { run, calls } = launchCc({ status: "blocked", cursor: 0 });
  assert.equal(run.status, 0, run.stderr);
  assert.doesNotMatch(run.stderr, /agent_not_ready|blocked during startup/);
  const keys = calls.filter((c) => c.startsWith("pane send-keys "));
  assert.deepEqual(keys, ["pane send-keys w1:p1 down", "pane send-keys w1:p1 enter"], calls.join("\n"));
  const prompt = calls.findIndex((c) => c.startsWith("agent prompt "));
  assert.ok(prompt > calls.indexOf("pane send-keys w1:p1 enter"), calls.join("\n"));
  assert.ok(calls.some((c) => c.startsWith("bot-worker add test-worker ")), calls.join("\n"));
});

test("launch.sh --engine cc: a trust question with Yes already selected gets Enter only (never a blind down+enter onto No)", () => {
  const { run, calls } = launchCc({ status: "blocked", cursor: 1 });
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(calls.filter((c) => c.startsWith("pane send-keys ")), ["pane send-keys w1:p1 enter"]);
});

test("launch.sh --engine cc: a slow start (herdr not ready yet) is waited for by polling the agent's status", () => {
  const { run, calls } = launchCc(
    { status: "unknown", unknownPolls: 3, startError: '{"error":{"code":"timeout","message":"agent test-worker did not become ready"}}' },
  );
  assert.equal(run.status, 0, run.stderr);
  assert.ok(calls.filter((c) => c.startsWith("agent get test-worker")).length >= 4, calls.join("\n"));
  assert.ok(!calls.some((c) => c.startsWith("pane send-keys ")), calls.join("\n"));
  assert.ok(calls.some((c) => c.startsWith("agent prompt ")), calls.join("\n"));
});

test("launch.sh --engine cc: an unknown start-up dialog fails loudly after the timeout, with the screen, before any prompt", () => {
  const { run, calls } = launchCc(
    { status: "blocked", screen: " Some new start-up question\n ❯ 1. Option A\n   2. Option B" },
    { LAUNCH_READY_TIMEOUT: "1" },
  );
  assert.equal(run.status, 1);
  assert.match(run.stderr, /launch: claude in pane w1:p1 is not ready for prompts after 1 s \(status blocked; herdr: .*agent_not_ready/);
  assert.match(run.stderr, /Some new start-up question/);
  assert.match(run.stderr, /tab w1:t1 left open/);
  assert.ok(!calls.some((c) => c.startsWith("agent prompt ") || c.startsWith("pane send-keys ") || c.startsWith("bot-worker ")), calls.join("\n"));
  assert.ok(!calls.some((c) => c.startsWith("tab close") || c.startsWith("workspace close")), calls.join("\n"));
});

test("launch.sh --engine cc: claude gone after start (herdr has no agent) fails at once with herdr's error", () => {
  const { run, calls } = launchCc({ status: "gone", startError: '{"error":{"code":"agent_exited","message":"claude exited"}}' });
  assert.equal(run.status, 1);
  assert.match(run.stderr, /claude did not start in pane w1:p1.*claude exited/s);
  assert.ok(!calls.some((c) => c.startsWith("agent prompt ")), calls.join("\n"));
});

// e2e 11 Dec: a first turn that ends at once (here: a login error) never shows "working", so herdr's prompt --wait
// prints agent_prompt_stalled although the transcript has the prompt: noise unless the prompt really did not arrive.
test("launch.sh --engine cc: herdr's prompt stall is kept off the console when the transcript has the prompt; shown when it does not", () => {
  const ok = launchCc({ status: "idle", promptStall: "arrived" });
  assert.equal(ok.run.status, 0, ok.run.stderr);
  assert.doesNotMatch(ok.run.stderr, /agent_prompt_stalled/);
  const lost = launchCc({ status: "idle", promptStall: "lost" }, { LAUNCH_CONFIRM_WAIT_S: "1", LAUNCH_CONFIRM_POLL_S: "0.1" });
  assert.equal(lost.run.status, 1);
  assert.match(lost.run.stderr, /launch: first prompt not confirmed after \d+ s \(window 1 s; Enter pressed: 0; herdr: .*agent_prompt_stalled.*\); check with: herdr agent read test-worker/s);
  // No input box on the screen: no blind Enter.
  assert.ok(!lost.calls.includes("agent send-keys test-worker enter"), lost.calls.join("\n"));
  assert.ok(!lost.calls.some((c) => c.startsWith("bot-worker ")), lost.calls.join("\n"));
});

// herdr's `agent prompt --wait` gives up after its own fixed 5 s check (agent_prompt_stalled), which a slow start on a
// loaded host fails although the prompt arrives later; the old one-shot check pressed Enter blind and gave up after
// about 30 s. launch.sh now polls for the prompt over a bounded window and presses Enter at most once, only when the
// prompt text visibly sits unsent in the agent's input box (between the screen's last two horizontal rules).
// Fake herdr (pi engine), state in <root>/st: `screen` is none | box | named (Claude Code's top rule titled with
// the worker name, as drawn under --name) | paste | echo (one plain rule among shell lines and prose); the prompt reaches the session
// file after `arriveAfter` pane reads (-1: never), or on Enter when `enterSubmits`.
function launchConfirm(
  scenario: { stall: boolean; screen?: "none" | "box" | "named" | "paste" | "echo"; arriveAfter?: number; enterSubmits?: boolean },
  extraEnv: Record<string, string> = {},
) {
  const root = mkdtempSync(join(tmpdir(), "launch-sh-confirm-"));
  const [bin, bots, work, home, st] = ["bin", "bots", "work", "home", "st"].map((d) => join(root, d));
  const botDir = join(bots, "test-bot");
  for (const d of [bin, botDir, work, home, st]) mkdirSync(d, { recursive: true });
  const log = join(root, "calls.log");
  const session = join(root, "session.jsonl");
  writeFileSync(join(st, "reads"), "0");
  fakeBin(
    bin,
    "herdr",
    `printf '%s\\n' "$*" >> "${log}"
st="${st}"
rule="────────────────────────────────────────"
case "$1 $2" in
  "agent get") exit 1 ;;
  "workspace list") echo '{"result":{"workspaces":[]}}' ;;
  "workspace create") echo '{"result":{"workspace":{"workspace_id":"w1"},"tab":{"tab_id":"w1:t1"},"root_pane":{"pane_id":"w1:p1"}}}' ;;
  "agent start") echo '{"result":{"agent":{"agent_session":{"value":"${session}"}}}}' ;;
  "agent prompt")
    printf '%s' "$4" > "$st/prompt"
    if [ "${scenario.stall ? 1 : 0}" = 1 ]; then echo '{"error":{"code":"agent_prompt_stalled","message":"no working state within 5000 ms"}}' >&2; exit 1; fi
    cp "$st/prompt" "${session}"; echo '{}' ;;
  "pane read")
    n=$(($(cat "$st/reads") + 1)); echo $n > "$st/reads"
    [ ${scenario.arriveAfter ?? -1} -lt 0 ] || [ $n -lt ${scenario.arriveAfter ?? -1} ] || cp "$st/prompt" "${session}"
    if [ -f "$st/submitted" ]; then printf '%s\\n' "$rule" "❯ " "$rule"; exit 0; fi
    case "${scenario.screen ?? "none"}" in
      box) printf '%s\\n' " pi v1" "" "$rule" "❯ $(cat "$st/prompt")" "$rule" "  ? for shortcuts" ;;
      named) printf '%s\\n' " Claude Code" "" "$rule$rule test-worker ─" "❯ $(cat "$st/prompt")" "$rule$rule" "  ? for shortcuts" ;;
      paste) printf '%s\\n' "$rule" "> [Pasted text #1 +3 lines]" "$rule" ;;
      echo) printf '%s\\n' "$ echo $rule" "$rule" "$ pi --no-skills" "$(cat "$st/prompt")" "note: $rule see above ─" ;;
      *) printf '%s\\n' " pi v1 starting..." ;;
    esac ;;
  "agent send-keys")
    if [ "${scenario.enterSubmits ? 1 : 0}" = 1 ]; then touch "$st/submitted"; cp "$st/prompt" "${session}"; fi ;;
  *) echo '{}' ;;
esac`,
  );
  fakeBin(bin, "bot-worker", `printf '%s\\n' "bot-worker $*" >> "${log}"`);
  const brief = join(botDir, "task.md");
  writeFileSync(brief, "# task\n");
  const t0 = Date.now();
  const run = spawnSync("sh", [LAUNCH, "--engine", "pi", "test-worker", brief, "30", work], {
    cwd: botDir,
    encoding: "utf8",
    env: { PATH: `${bin}:${process.env.PATH}`, HOME: home, PASEO_BOTS_ROOT: bots, BOT: "test-bot", WORKER_MODEL: "", LAUNCH_CONFIRM_POLL_S: "0.1", LAUNCH_CONFIRM_WAIT_S: "2", ...extraEnv },
  });
  const calls = existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : [];
  const enters = calls.filter((c) => c === "agent send-keys test-worker enter").length;
  const reads = Number(readFileSync(join(st, "reads"), "utf8"));
  return { run, calls, enters, reads, ms: Date.now() - t0 };
}

test("launch.sh confirm: herdr sees the prompt taken: no polling, no Enter", () => {
  const { run, calls, enters, reads } = launchConfirm({ stall: false });
  assert.equal(run.status, 0, run.stderr);
  assert.equal(enters, 0, calls.join("\n"));
  assert.equal(reads, 0, calls.join("\n"));
  assert.ok(calls.some((c) => c.startsWith("bot-worker add test-worker ")), calls.join("\n"));
});

test("launch.sh confirm: a prompt stall, then the prompt reaches the session file after several polls: launched, no Enter", () => {
  const { run, calls, enters, reads } = launchConfirm({ stall: true, screen: "none", arriveAfter: 5 });
  assert.equal(run.status, 0, run.stderr);
  assert.doesNotMatch(run.stderr, /agent_prompt_stalled/);
  assert.ok(reads >= 5, `reads ${reads}`);
  assert.equal(enters, 0, calls.join("\n"));
  assert.ok(calls.some((c) => c.startsWith("bot-worker add test-worker ")), calls.join("\n"));
});

for (const screen of ["box", "named", "paste"] as const) {
  test(`launch.sh confirm: the prompt sits unsent in the input box (${screen}): one Enter submits it, launched`, () => {
    const { run, calls, enters } = launchConfirm({ stall: true, screen, enterSubmits: true });
    assert.equal(run.status, 0, run.stderr);
    assert.equal(enters, 1, calls.join("\n"));
    assert.ok(calls.some((c) => c.startsWith("bot-worker add test-worker ")), calls.join("\n"));
  });
}

test("launch.sh confirm: the prompt stays in the box after Enter: still one Enter only, fails when the window ends", () => {
  const { run, calls, enters, ms } = launchConfirm({ stall: true, screen: "box", enterSubmits: false });
  assert.equal(run.status, 1);
  assert.equal(enters, 1, calls.join("\n"));
  assert.ok(ms >= 1000, `gave up after ${ms} ms, well before the 2 s window`);
  assert.match(run.stderr, /first prompt not confirmed after \d+ s \(window 2 s; Enter pressed: 1; herdr: .*agent_prompt_stalled/s);
  assert.ok(!calls.some((c) => c.startsWith("bot-worker ")), calls.join("\n"));
});

test("launch.sh confirm: the prompt never arrives and there is no input box: no Enter, fails when the window ends", () => {
  const { run, calls, enters, ms } = launchConfirm({ stall: true, screen: "none" });
  assert.equal(run.status, 1);
  assert.equal(enters, 0, calls.join("\n"));
  assert.ok(ms >= 1000, `gave up after ${ms} ms, well before the 2 s window`);
  assert.match(run.stderr, /Enter pressed: 0/);
});

test("launch.sh confirm: the prompt echoed by the shell outside any horizontal rules never triggers Enter", () => {
  const late = launchConfirm({ stall: true, screen: "echo", arriveAfter: 5 });
  assert.equal(late.run.status, 0, late.run.stderr);
  assert.equal(late.enters, 0, late.calls.join("\n"));
  const never = launchConfirm({ stall: true, screen: "echo" });
  assert.equal(never.run.status, 1);
  assert.equal(never.enters, 0, never.calls.join("\n"));
});

// <bot folder>/.worker-rules.md: standing instructions for that bot's workers. The first prompt names the file, in its
// middle (prompt_unsent matches the first and last 24 characters); without the file it is exactly the text below.
const RULES = "RULES-CONTENT: say hello\n";
const promptOf = (calls: string[]) => calls.find((c) => /(^| herdr )agent prompt /.test(c))!.replace(/^.*?agent prompt \S+ /, "");
const promptText = (prompt: string, bot: string, bots: string, rules = false) => {
  const minutes = /\(about (\d+) min\)/.exec(prompt)?.[1];
  const name = /--from worker:(\S+)/.exec(prompt)?.[1];
  const brief = /^Read and carry out (\S+) /.exec(prompt)?.[1];
  const sentence = rules ? ` Before you report, also follow ${realpathSync(bots)}/${bot}/.worker-rules.md: standing instructions for this bot's workers.` : "";
  const dm = `bot-dm ${bot} --from worker:${name} --kind report`;
  return `Read and carry out ${brief} (about ${minutes} min).${sentence} When done, report with: ${dm} --text "<one-line status; report path>". If you are stuck (a decision, permission or sign-in you need, an error you cannot fix), send: ${dm} --status blocked --text "BLOCKED: <what you need>", then wait. Never ask a question only in your own chat.`;
};
/** The fakes log all of the call's arguments: the prompt, then herdr's own options. */
const gets = (prompt: string, text: string) => assert.equal(prompt.slice(0, text.length), text);

// Under bash too: that is macOS's /bin/sh. Outside POSIX mode it reads some quoting unlike Linux's dash (v0.1.33's
// launcher stopped before the prompt on every Mac).
const noBash = spawnSync("bash", ["-c", "exit 0"]).status !== 0 && "no bash here";
for (const shell of ["sh", "bash"]) {
  const skip = shell === "bash" && noBash;
  for (const engine of ["pi", "cc", "agy", "codex"]) {
    const bot = engine === "cc" ? "test-bot" : "tmp-bot";
    const go = (files: { rules?: string; stray?: string }) => {
      const { run, calls, bots } = engine === "cc" ? launchCc({ status: "idle", ...files, shell }) : launch({}, engine, { ...files, shell });
      assert.equal(run.status, 0, run.stderr);
      return { prompt: promptOf(calls), bots };
    };
    test(`launch.sh --engine ${engine}, under ${shell}: the bot's own .worker-rules.md adds one sentence with its path to the first prompt`, { skip }, () => {
      const { prompt, bots } = go({ rules: RULES });
      gets(prompt, promptText(prompt, bot, bots, true));
      assert.doesNotMatch(prompt, /RULES-CONTENT/);
    });
    test(`launch.sh --engine ${engine}, under ${shell}: a bot without .worker-rules.md (or an empty one) gets the plain prompt, also when another bot or the bots root has the file`, { skip }, () => {
      for (const files of [{}, { rules: "" }, { rules: " \n\n" }, { stray: RULES }]) {
        const { prompt, bots } = go(files);
        gets(prompt, promptText(prompt, bot, bots));
        assert.doesNotMatch(prompt, /worker-rules/);
      }
    });
  }
}

test("launch.sh: BOT= from another folder, without PASEO_BOTS_ROOT, uses the named bot's .worker-rules.md", () => {
  const { run, calls, bots } = launch({}, "pi", { rules: RULES, stray: "wrong file\n", elsewhere: true });
  assert.equal(run.status, 0, run.stderr);
  gets(promptOf(calls), promptText(promptOf(calls), "tmp-bot", bots, true));
});
