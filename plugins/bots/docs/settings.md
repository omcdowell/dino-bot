# Host settings (`~/bots/.settings.json`)

One file, one schema (`server/settings.ts`). Every key is optional; a bad value falls back to its
default on its own. A public install has no file: bots name the user "the user", there is no
escalation bot (`--kind escalate` is refused with advice), OptChat uses the model the user signed
in with, workers run in the plugin's own herdr session, and no add-ons load.

```json
{
  "user": { "name": "Sam", "aliases": ["sam"] },
  "escalation": "coordinator",
  "defaultModel": "anthropic/claude-sonnet-5-6",
  "compactorRunner": "pi",
  "herdr": { "session": "paseo-bots" },
  "rooms": { "fullTools": false },
  "extensions": ["/abs/path/to/addon/index.ts"],
  "addons": { "<add-on>": { "url": "http://<usage host>:<port>", "consumer": "<consumer>", "label": "<consumer> pool" } }
}
```

| Key | Default | Used for | Override |
|---|---|---|---|
| `user.name` | `"the user"` | The user's name in bot prompts, DM notes, refusals and the bot-dm block of new bots ("not from Sam"). OptChat bots get it as `BOTS_USER_NAME`. | – |
| `user.aliases` | `[]` | Other party ids that mean the user: `bot-dm <alias>` and old ledger lines read as `user`. OptChat: `BOTS_USER_ALIASES`. | – |
| `escalation` | `null` | Bot that receives `bot-dm --kind escalate` (the "FC" in the DM rules). OptChat: `BOTS_ESCALATE_TO`. | `BOT_DM_FC` (bot-dm) |
| `defaultModel` | `null` | OptChat model for a bot's first chat when neither the bot's `.bot.json` `chat` nor a "bot" agent profile picks one. | – |
| `workerEngine` | absent (automatic) | Engine herdr workers start on: `"cc"` (Claude Code), `"pi"`, `"agy"` (Antigravity, opt-in: never automatic; it uses the Google AI plan's quota), or `"codex"` (OpenAI Codex, opt-in: never automatic; it uses the ChatGPT plan's quota); absent = Claude Code when it is signed in, else pi (owner, 15 Nov). The global default only: set from the app (Settings > host > Agents > "Workers", RPCs `workers.settings` / `workers.settings.set`). A bot's own default is `"workers": {"engine", "model"}` in its `.bot.json`, which the bot sets when the user asks (the workers skill, section 2a). The workers skill's `launch.sh` reads both at every launch (`worker-default.mjs`), so a change needs no reload. | `--engine`, `WORKER_ENGINE` (one launch) |
| `compactorRunner` | `null` | Where Claude Code bots' memory summaries run by default (FF1): `"in-session"` (alias `"cc"`; the bot's own Claude Code session, Claude models only) or `"pi"` (the host's `pi` CLI on its own pi sign-in, any model pi has). `null` = automatic: pi when the bot's compaction model is not a Claude one, else in-session. A bot's own OptChat profile `config.json` `compactorRunner` (same values; the app's Edit sheet "Summaries run on") wins. Bots on an engine with its own one-shot completion (engine contract `caps.complete`; today Antigravity, `agy -p` on the owner's Google plan, on Gemini 4 Hydrogen at low thinking whatever the chat's model, or the chat's model at its lowest level when the account's `agy models` list has no Hydrogen) do not read this key: their profile's `compactorRunner` is `"engine"` (that engine; also what automatic means for them, and what an older `"in-session"` reads as) or `"pi"`. **Claude compactors, whatever the engine:** a compaction model that is a Claude one (`anthropic` / `claude-…`) runs on Claude Code when Claude Code is installed on the host, on its sign-in and on exactly the model named; repeated summaries read their shared text from the prompt cache. If that fails (signed out, over its limit, model unknown to it, no answer in 90 s) the next route writes the line and the failed one rests 5 min. Antigravity: Claude Code, then `agy -p` on its own Claude, then Gemini 4 Hydrogen low; with an explicit `"engine"`, `agy -p` only. Codex: Claude Code, then its own summary model. A bot on the pi engine (which does not read this key): Claude Code, then pi's own Anthropic sign-in or API key, then the light model of the chat's own provider, with one notice in the chat. Without Claude Code on the host the remaining routes apply unchanged. Imports (`optchat import`, `/optchat import`) stay on pi's sign-ins with the import's own model; `/optchat model` only changes the model named, from the next summary. `"engine"` is refused for other bots (the Edit sheet does not offer it; a hand-written one reads as automatic, with a warning in the bot's chat). When pi fails (not installed, not signed in, unknown model, provider error, 5 min timeout) the summary runs in-session instead and pi rests 5 min; each fallback is a line in the profile's `compactor-runner.jsonl`. Usage per runner goes to the profile's `compactor-usage.jsonl` (`runner` `in-session`, `engine` or `pi`; pi lines carry pi's usage with `$` cost). Read at every summary: no reload. `pi` binary: `DINOBOT_PI_BIN`, else PATH, else `~/.local/bin`. | – |
| `herdr.session` | `"paseo-bots"` | Named herdr session for workers; `null` = the user's own default herdr server. | – |
| `workerNotify` | `true` | One system DM (`worker:stall-watch`, kind info, no phone push) to a bot about a worker it launched that is stuck without reporting: blocked on a prompt for 60 s (with its last pane lines), idle past the 2 min grace, stopped on an error (401: sign in again; 429: reset time), or gone (with the resume command). Once per worker, launch and condition (`$XDG_STATE_HOME/bot-dm/worker-notices.jsonl`). Watches herdr events on the workers' herdr instance, with a 30 s check as the fallback (`server/worker-notify.ts`). `false` turns it off; read at plugin start. | – |
| `rooms.fullTools` | `false` | Group chat tools (27 Oct: "A for groupchats with a toggle in settings to go to B"). `false` (A): room sessions talk and look things up, read-only (files only in the room folder and the bots folder, no credentials, public web pages only). `true` (B): the same tools as a bot's main chat (never `ask_user_question`). Set from the app (Settings > host > Agents > "Group chats: full tools", RPCs `rooms.settings` / `rooms.settings.set`). pi-optchat reads this key itself on every room turn (`OPTCHAT_ROOM_SETTINGS`), so a change applies from the next room turn without a reload. | – |
| `extensions` | `[]` | Add-on modules (absolute, or relative to this file) loaded by `server/extensions.ts`. | – |
| `addons.<key>` | `{}` | Config for an add-on, read by the add-on from `api.settings.addons`. A usage add-on can read its own key here (usage source, rate-limit card reset times, Live Activity weekly gate). | add-on's own env |

File location: `PASEO_BOTS_SETTINGS`, else `$PASEO_BOTS_ROOT/.settings.json`, else `~/bots/.settings.json`.

The user's DM party id is always `user` on the wire; the app shows them as "You". The plugin reads
the file once at start (a plugin reload applies a change); bot-dm reads it on every run.

## `models` (setup's "Choose models", rel-demo)

```json
"models": {
  "bots":       { "provider": "openai-codex", "model": "gpt-6-sol",     "thinking": "medium" },
  "compaction": { "provider": "openai-codex", "model": "gpt-5.6-terra", "thinking": "low" },
  "workers":    { "provider": "openai-codex", "model": "gpt-6-sol",     "thinking": "high" }
}
```

Written by the `setup.apply` RPC (the app's model step; the lists come from pi). `bots` is the model and effort of new bot chats (it also sets `defaultModel`); `compaction` is read at every summary by each bot whose OptChat `config.json` names no `compactor` (new bots; pi chats find this file through `OPTCHAT_HOST_SETTINGS`), and copied into the `config.json` of older bots that carry setup's copy (`setup: true`). `anthropic/claude-sonnet` there, or in a bot's own `compactor`, means the newest Sonnet: the plugin asks the Models API for it (else what the installed Claude Code names, else the last known, else a built-in version; kept in `.claude-models.json` in the bots root), never a preview, and a version that is refused is followed by the one before it. `scripts/summaries-follow-default.mjs` moves a machine's older bots to it (dry run unless `--apply`; `--undo`). `workers` goes into those bots' `subagent` and `workers` into pi's defaults in the DinoBot pi dir (`PI_CODING_AGENT_DIR/settings.json`), so a plain `pi` in a herdr pane uses it; bots also get it as `BOTS_WORKER_MODEL` ("provider/model:thinking"). `thinking` is null for models without an effort setting. Nothing is hard-coded: with no `models` the plugin names no model and OptChat uses its own default. A bot whose `.bot.json` has its own `chat` (picked by the user) is left alone.
