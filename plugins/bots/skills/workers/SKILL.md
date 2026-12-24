---
name: workers
description: Run herdr worker agents (Claude Code or pi sessions in herdr panes) for a bot. Use when a task is big enough to hand off to a worker; covers the brief, starting (launch.sh), the default engine and model (and changing them for this bot), reporting, steering, budgets, checking the result, recovery after a crash or stall, and closing.
---

# Workers

A worker is an interactive Claude Code session (section 9) or a pi session
in a herdr pane that does one task for you and reports back with `bot-dm`. You brief it, start it, check on it, verify what it did and close it. Its report is
a claim, not a result: the task is done only when you have checked the work yourself.

Your shell already points `herdr` at the workers' own herdr instance (`HERDR_SESSION` and
`HERDR_SOCKET_PATH` are set for you); do not change them. herdr commands print JSON; read ids
from it, never guess them. `launch.sh` is next to this file; `herdr --skill` prints herdr's
own guide if you need a command not covered here.

## 1. Brief: one task, one file

Write the brief to a file before starting anything (for example `<your bot folder>/tasks/<task>.md`).
One task per worker. The brief says:

- **Goal**: what "done" looks like, in one or two sentences, and how you will check it.
- **Where**: repo, branch to start from, the worktree or folder to work in. Never your own
  checkout or another worker's.
- **Rules**: what it must not do (push, merge, deploy, edit files outside its folder, commit
  trailers such as Co-Authored-By if the project forbids them). It restarts or reloads DinoBot
  only when that is its task, and only with `bot-restart` (it waits until no bot is mid-turn,
  acts once and checks DinoBot is back).
- **Budget**: one advisory spend figure in US$ ("Budget: US$5") and a time estimate in minutes;
  one figure, no separate stop figure (section 5).
- **Report**: the report file path (`<task>.report.md` next to the brief) and what goes in it:
  files changed, commits, test commands with pass/fail counts, open questions. For a bug the
  user reported: how the bug was reproduced, and the same screen (or command output) after the fix.
- **How to report**: `bot-dm <your bot> --from worker:<name> --kind report --text "<one-line status; report path>"`.
- **When stuck**: "If you are stuck (decision, permission, sign-in, an error you cannot fix),
  send `bot-dm <your bot> --from worker:<name> --kind report --status blocked --text "BLOCKED: <what you need>"`,
  then wait. Never ask a question only in your own chat." (launch.sh's first prompt says this too.)

Layout: one herdr **workspace per project**, one **tab per task**. `launch.sh` does this.

Estimates are LLM time: a worker task takes minutes to an hour, not days or weeks. Size and
describe tasks that way ("about 20 min"), and split anything that looks longer than an hour.

## 2. Start

Use the bundled script (run it in your own shell, not in a worker's pane):

```sh
sh <this skill dir>/launch.sh [--engine pi|cc|agy] <name> <brief-file> <minutes> [cwd]
```

- `--engine`: `cc` for Claude Code (section 9), `pi` (any other provider) or `agy` for Antigravity (section 10, opt-in). Leave it out to use the
  default (section 2a); give it only when the user asks for a different engine for this one task.

- `<name>`: the worker and tab name, `[a-z][a-z0-9_-]{0,31}`, unique among live workers.
- `<cwd>`: the folder the worker runs in (default: the current directory). Its last path
  part is the project, i.e. the workspace label (override with `PROJECT=<label>`).
- Your bot name (the folder under the bots root) comes from `$BOT`, or from the current
  directory when you run it from your bot folder.
- Model: `$WORKER_MODEL` if set, else the default (section 2a): the model and effort chosen for
  workers, as `provider/model:thinking`. If none is set, the engine uses its own default. Pick
  another model only when the user asks.
- Sign-ins: the worker's pi uses the same pi folder as the bots (`$PI_CODING_AGENT_DIR`, else
  DinoBot's own, where the app's Providers page signs in), so a sign-in there reaches workers
  too. When none is set, pi's default `~/.pi/agent`.
- Skills: the worker shortlist only. The worker's pi starts with `--no-skills` plus
  `--skill <folder>` for each skill named in `worker-skills.txt` next to `launch.sh`
  (`diagnose`, `tdd`, `screenshot-app`, `herdr`; their folders sit next to this skill's
  folder). It does not see your skills, the user's global skills or this one (workers do not
  start workers). `WORKER_SKILLS=<skill folder>[:<another>]` adds more (each becomes
  `--skill <path>`); an entry `none` drops the shortlist (`WORKER_SKILLS=none`: no skills).
- Context cap (pi): the worker's pi loads `worker-compact-cap.ts` (next to launch.sh; another
  file with `WORKER_COMPACT_EXT`, none with `WORKER_COMPACT_EXT=`) and compacts its context past the cap
  (200k tokens). For one large task, put `PI_WORKER_COMPACT_AT=300000` in front of the launch
  command; launch.sh sets it in the worker's pane.
- Standing instructions for this bot's workers: when `.worker-rules.md` in your bot folder exists and
  is not empty, the first prompt of every worker you start (any engine) also says "Before you report,
  also follow <path>: standing instructions for this bot's workers." Only your own workers get it,
  not another bot's. Write it when the user asks for a rule for all your workers; there is none by
  default. A worker you start by hand needs the sentence too: put it in your first prompt.

### 2a. Default engine and model

With no `--engine`, launch.sh (its `worker-default.mjs`) takes the first of:

1. `WORKER_ENGINE` / `WORKER_MODEL` in your shell (this launch only);
2. **your own default**: `"workers": {"engine": "cc" | "pi" | "agy", "model": "provider/model:thinking"}` in
   `.bot.json` in your bot folder (either key may be left out);
3. **the user's global default**: the app's Settings (Host › Agents › Workers: Automatic, Claude Code, pi or Antigravity), saved as
   `workerEngine` in the bots settings file (`<bots root>/.settings.json`), and the worker model
   from setup (`models.workers` there);
4. automatic: Claude Code when it is signed in on this computer, else pi.

The app changes only the global default. When the user asks you to use another engine or model
for *your* workers ("use pi for your workers", "your workers should run Sonnet"), set yours in
`.bot.json` and keep every other key, for example:

```sh
node -e 'const f=".bot.json",fs=require("fs"),j=JSON.parse(fs.readFileSync(f,"utf8"));j.workers={...j.workers,engine:"cc"};fs.writeFileSync(f,JSON.stringify(j)+"\n")'
```

Remove `workers` (or one of its keys) to follow the global default again. Change it only when the
user asks, tell them what you set, and never change `.settings.json` (the global default) yourself:
point the user to the app's Settings. If they want something finer (per project, per kind of
task), write it down in a skill of your own and pass `--engine` / `WORKER_MODEL` accordingly.

What it does, so you can do it by hand if needed:

```sh
herdr workspace create --cwd <cwd> --label <project> --no-focus   # once per project: .result.workspace.workspace_id, .result.tab.tab_id, .result.root_pane.pane_id
herdr tab create --workspace <workspace_id> --cwd <cwd> --label <name> --no-focus   # each further task: .result.root_pane.pane_id
herdr pane run <pane_id> "export PI_CODING_AGENT_DIR='$PI_CODING_AGENT_DIR'"   # only when it is set
herdr agent start <name> --kind pi --pane <pane_id> --timeout 60000 -- --model "<worker model>" --no-skills --skill <skills dir>/diagnose --skill <skills dir>/tdd --skill <skills dir>/screenshot-app --skill <skills dir>/herdr --session-id <session-id> --name <name>
herdr agent prompt <name> "Read and carry out <brief> (about <minutes> min). When done, report with: bot-dm <bot> --from worker:<name> --kind report --text \"...\". If you are stuck (a decision, permission or sign-in you need, an error you cannot fix), send: bot-dm <bot> --from worker:<name> --kind report --status blocked --text \"BLOCKED: <what you need>\", then wait. Never ask a question only in your own chat." --wait --until working --until blocked --timeout 60000
bot-worker add <name> --pane <pane_id> --minutes <minutes>   # in YOUR shell, right after the first prompt
```

launch.sh does that last step itself (with the session file, launch id, engine and minutes the
stall and background-job checks need): after launch.sh, do **not** run `bot-worker add` again. Run
it yourself only for a worker started by hand, or when launch.sh says "bot-worker add failed".
`<skills dir>` is the folder that holds this skill's folder (one `--skill` per name in
`worker-skills.txt`, plus any `WORKER_SKILLS` paths).

The script prints one JSON line (also saved as `<brief>.launch.json`): name, bot, workspace,
tab, pane, cwd, `session_id` and `session_file`. Keep it: you need the session id to resume.

## 3. Reports

The worker ends with `bot-dm <your bot> --from worker:<name> --kind report --text "..."`; it
arrives as a DM in your chat. The registration (launch.sh's `bot-worker add`) makes your sidebar row show "waiting for
workers" until the worker reports, goes idle or its pane closes. `bot-worker list` shows each
worker's state: running, blocked, stalled (with the error) or unknown.

A report sent with `--status blocked` ("BLOCKED: <what it needs>") means the worker is stuck and
waiting for you: it stays blocked (`waiting: "report"` in `bot-worker list`), not finished, until
you answer it (`herdr agent prompt <name> "…"`) and it reports again, or you `bot-worker done` it.

If a worker gets stuck without saying so, the plugin tells you: one system DM from
`worker:stall-watch` (kind info, no reply needed) per launch and case, when a worker that has not
reported is blocked on a prompt for a minute (with the last lines of its pane), stopped without
reporting (with its last message), stopped on an error (401: it needs signing in again; 429: the
reset time if known), or is gone (with the resume command). Read the pane, then answer, resume or
close it. Hosts can turn this off with `"workerNotify": false` in the bots root's `.settings.json`.

## 4. Steer

```sh
herdr agent prompt <name> "<text>" --wait --until working --until blocked --timeout 60000
herdr agent read <name> --source recent-unwrapped --lines 80     # what it is doing
herdr agent get <name>                                           # state; .result.agent.agent_session.value = session file
```

- `agent_blocked`: the worker is at a question or approval prompt; nothing was sent. Read the
  pane (`herdr agent read`) and decide; do not approve anything the user has not approved.
- `agent_prompt_stalled` or `timeout` does not prove the prompt was lost. Before sending it
  again, check it arrived: `grep -c '<a distinctive phrase from your prompt>' <session_file>`.
  If it is there, wait. If not, read the pane: text left unsent in pi's input box (common
  right after start-up) needs only `herdr agent send-keys <name> enter`; otherwise send it once more.
- Prompting a worker that is busy queues the text as a steer for its running turn.

## 5. Budgets

Put a budget in every brief ("Budget: US$5"). It is advisory. It is the same for pi and Claude Code workers:
the worker shows its session's spend in its status line, the last lines of the pane, and you
watch it; nothing in the worker blocks its tools.

```sh
herdr agent read <name> --source visible --lines 4 | grep -o '\$[0-9][0-9.]*'
```

pi shows `$<spent>`; a Claude Code worker shows `$<spent>`, or `$<spent> / budget $<n>` when
the brief has a `US$<n>` figure (section 9). `(sub)` after the figure means a subscription: the
figure is what the same tokens would cost at API prices; still count it against the budget. Check the
spend when you check progress. At the budget, look at the work: let a worker that is close to
done finish; stop one that is stuck (`herdr agent send-keys <name> esc`, then ask it to write its
report so far). Judge the work, not the figure. Tell the user only when a task goes far over
(about three times its budget, or US$30).

## 6. Check the work (never trust a report)

A report is a claim. Before you tell anyone a task is done:

- **Commits**: `git log --oneline <base>..<branch>` and `git show --stat` in the repo; the
  commits exist, are on the right branch, and touch only what the brief allowed.
- **Tests**: run the test commands yourself in a fresh worktree or clone of that branch
  (`git worktree add <tmp dir> <branch>`), not in the worker's folder, and compare pass counts
  with the report.
- **Claims**: re-check each factual claim the report makes (a file exists, a flag works, a bug
  no longer reproduces) with your own command.
- **Reported bugs**: a bug the user reported counts as fixed only when the worker reproduced it
  first and the report shows the same screen or command after the fix (the `screenshot-app`
  skill for UI). A bug reported twice also gets a regression test.
- **Trailers**, if the project forbids them:
  `git log --format=%B <base>..<branch> | grep -iE '^(co-authored-by|signed-off-by):'` must print nothing.
- **Rules**: nothing pushed, merged or deployed that the brief did not allow.

If something is wrong, send the worker the exact failure (section 4) rather than fixing it
quietly; then check again.

## 7. Recovery

- **pi exited mid-task** (the tab shows a shell prompt, `herdr agent get <name>` says not
  found): start pi again in the **same pane** (same folder) with the **same session id**, then
  re-prompt. `--session-id` reopens the existing session, so the worker keeps its context:

  ```sh
  herdr agent start <name> --kind pi --pane <pane> --timeout 60000 -- --model "<worker model>" --no-skills --skill <skills dir>/diagnose --skill <skills dir>/tdd --skill <skills dir>/screenshot-app --skill <skills dir>/herdr --session-id <session_id> --name <name>
  herdr agent prompt <name> "pi restarted. Carry on with <brief> from where you stopped; check git status first." --wait --until working --until blocked --timeout 60000
  ```

  The session id is project-scoped: run it in the same folder, or pi starts a new, empty session.
- **Rate limit, overload (429/503/529) or network errors**: pi and Claude Code retry by themselves. If the worker
  went idle on an error without reporting (`bot-worker list` shows it as stalled, and the plugin
  DMs you once from `worker:stall-watch`), wait a few minutes, then prompt it to continue. Do not start a second worker on the same task.
  Both engines are checked through their session file: pi's (herdr reports it) and Claude Code's transcript
  (launch.sh records it with `bot-worker add --session`). A Claude Code worker still retrying shows as running.
  Only a worker added without a session file (an older launch, or `bot-worker add` by hand) is checked from the
  last lines of its pane, which can show a retry line ("429 … Retrying in 11s") as stalled: read its pane.
- **Blocked** for a long time: read the pane, then answer or press `esc` (`herdr agent send-keys`).

## 8. Close

When the work is checked (or you stop waiting on it):

```sh
bot-worker done <name>              # stop counting it (also clears a stalled worker)
herdr tab close <tab_id>            # ends the worker's pi
herdr workspace close <workspace_id>   # when the project's last task is closed
```

Close only tabs and workspaces you created. A daily cleanup may close workers idle for about
two days, but close yours yourself when they are done.

## 9. Claude Code workers (`--engine cc`)

The plain interactive Claude Code TUI (`claude`, herdr's `claude` kind) in the pane; never
`claude -p`. Same brief, first prompt, `bot-dm` report, `bot-worker add`/`done`, shortlist.
Differences:

- **Files**: `<brief without .md>.cc/` holds `settings.json` (passed with `--settings`),
  `plugin/` (a session-only plugin whose `skills/` links the shortlist plus `WORKER_SKILLS`; the
  worker sees them as `worker:tdd` and so on), `budget` and `cost.json`.
  `--setting-sources project,local` keeps the user's own settings, hooks, plugins and skills out
  (as pi's `--no-skills`).
- **Token trim** (first request ~8.2K tokens instead of ~19.9K): `--tools
  Bash,Read,Edit,Write,Glob,Grep,Skill` (override with `CC_WORKER_TOOLS`), `--strict-mcp-config`
  (no MCP servers), `--exclude-dynamic-system-prompt-sections`; in `settings.json` no CLAUDE.md
  from the home folder (`claudeMdExcludes`; the project's own CLAUDE.md still loads), no
  attribution note, no auto memory; env: no prompt suggestion, session title or other
  non-essential traffic, no built-in skills, Artifact or Workflow. Auto-compact stays on, at
  200k tokens (`autoCompactWindow`; `PI_WORKER_COMPACT_AT` raises it, as for pi).
- **Login**: `CC_WORKER_CONFIG_DIR=<dir>` gives the worker its own `CLAUDE_CONFIG_DIR` (its own
  login, or none when it goes through a proxy). Empty: the user's own Claude Code login.
  `DINOBOT_CLAUDE_CONFIG_DIR`, when set, comes first: the login the app's Claude Code card shows.
  `CC_WORKER_BASE_URL=<url>` (with `CC_WORKER_AUTH_TOKEN`) sends it through a proxy that holds
  the login. A folder Claude Code has not trusted yet is accepted for it at start.
- **Start-up**: launch waits until herdr has the agent idle (`herdr agent get`, up to
  `LAUNCH_READY_TIMEOUT` s, default 120), answers the folder trust question, then sends the first
  prompt and confirms it in the transcript. herdr's `agent_not_ready` at a new folder is expected and
  not shown. Any other start-up screen: launch exits 1 with that screen, no prompt sent, tab left open.
- **Model**: `CC_WORKER_MODEL` (`--model`), else the worker model (section 2a) when it is `anthropic/...`
  (its `:thinking` becomes `--effort`), else Claude Code's default.
- **Session**: `session_id` in the launch JSON is a UUID; `session_file` is Claude Code's
  transcript (`<config dir>/projects/<cwd with / as ->/<uuid>.jsonl`; the worker's config dir, found by
  the uuid once the first prompt is in, not your own `CLAUDE_CONFIG_DIR`). launch.sh also records it in the
  launch registry (`bot-worker add --session`), so `bot-worker list` reads it for a stall, as pi's session.
- **Budget**: as for pi (section 5): the bot watches the spend and, at the budget, judges the
  work; no hook blocks a tool call, and a budget is optional. The status line
  (`cc-status.mjs`) shows Claude Code's own session cost (API prices, subagents included; it
  keeps counting across a restart, saved in `cost.json`) and, when there is one, the budget:
  `$WORKER_BUDGET_USD`, else the first `US$<n>` in the brief, written to `.cc/budget` (write
  another number there to change what it shows). Spend: read the pane or
  `cat <brief>.cc/cost.json`.
- **Restart** (claude exited): in the same pane, `CLAUDE_CONFIG_DIR` as before,
  `herdr agent start <name> --kind claude --pane <pane> --timeout 60000 -- --resume <session_id> --settings <brief>.cc/settings.json --setting-sources project,local --plugin-dir <brief>.cc/plugin --tools Bash,Read,Edit,Write,Glob,Grep,Skill --strict-mcp-config --exclude-dynamic-system-prompt-sections`,
  then prompt it to carry on.
- Workers never update Claude Code themselves (`DISABLE_AUTOUPDATER`), and keep their temp
  files in `.cc/tmp` (`CLAUDE_CODE_TMPDIR`).

## 10. Antigravity workers (`--engine agy`)

Opt-in only (`--engine agy`, `WORKER_ENGINE=agy`, `"workers": {"engine": "agy"}` in your `.bot.json`, or the
user's choice of Antigravity in the app's Settings; never the automatic choice): agy workers spend the owner's Google AI Pro quota, which
the Antigravity bots share, so use them only when the user asks. launch.sh starts the unmodified
interactive `agy` TUI (herdr's `agy` kind, on agy's own sign-in, `~/.local/bin` put on the pane's PATH) with
`--model gemini-4-neon-high --dangerously-skip-permissions --log-file <brief without .md>.agy/agy.log`
(agy's slug `<model>-<level>`: agy refuses `--effort` for Neon; `AGY_WORKER_MODEL=<model>[:level]`, `AGY_WORKER_EFFORT`, or a worker model `agy/<model>:<level>` change it). A first start of the agy TUI stops on agy's Terms of Service screen: launch fails with that message; the user accepts it once by hand. agy's folder trust question is answered Yes (as for Claude Code).
Same brief, first prompt, `bot-dm` report and `bot-worker add`/`done`; no skill shortlist (agy has no
`--skill`). `session_id` in the launch JSON is agy's conversation id (from its log; empty if not found);
**restart** in the same pane with `herdr agent start <name> --kind agy --pane <pane> --timeout 60000 --
--conversation <session_id> --model gemini-4-neon-high --dangerously-skip-permissions`. agy keeps
no session file a stall check can read, so `bot-worker list` judges it from herdr's status and the pane's
last lines (section 7).
