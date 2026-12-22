// The typed schema of DINOBOT_HOME/config.json: every setting DinoBot's own code reads, with its
// type, default, and the environment variable it replaces. Plain ESM, no dependencies.
// docs/config.md is generated from this file and lib/env-registry.json (build/config-doc.mjs);
// test/config-schema.test.mjs fails when the doc, the registry or the code drift apart.
//
// A key's fields:
//   type      "string" | "int" | "number" | "bool" | "enum" | "list"   (list = array of strings; env: comma list)
//   values    enum only: the allowed values
//   min/max   int and number only
//   aliases   words a string value may also be, and the value each means (DINOBOT_ENGINE_IDLE_MINUTES=never -> 0)
//   default   used when neither config.json nor an override sets it (undefined: none)
//   env       the environment variable this key replaces. It is still read for one release (it wins
//             over config.json, so an old setting keeps working = the rollback) and logs one
//             deprecation line per process. Removed in the release after. For the Paseo/bots keys
//             (`since` 2) it is the variable the daemon reads: set in its environment it still wins
//             there, and a line typed into daemon.env is adopted into config.json.
//   invert    bool only: the legacy variable means the opposite (DINOBOT_NO_PATH_LINK=1 -> false)
//   daemonEnv written into the daemon's env file from this key (the daemon and the bots plugin
//             read it there); daemon.env is generated from config, not edited
//   whenSet   daemonEnv only: the line is written only when the key is set (config.json or its env
//             var), so the daemon's own default applies otherwise; bools are written as 1 / 0
//   since     daemonEnv only: the daemon.env generation that added the key (default 1, R15). A line
//             for a key newer than the file's generation, typed into daemon.env by hand, moves into
//             config.json (adoptDaemonEnvSettings), so an old rollback flag is kept, not dropped
//   answer    may be given in an answers file (install.sh --answers-file / dinobot setup --answers-file)
//   doc       one line for docs/config.md

export const CONFIG_VERSION = 1;

/** daemon.env's generation (its header says which): 1 = R15, 2 = the Paseo/bots settings below. */
export const DAEMON_ENV_GEN = 2;

// The daemon and the bots plugin read these from their environment (daemon.env); defaults are the
// daemon's own, so only a set key is written (whenSet).
const D = (o) => ({ whenSet: true, since: 2, ...o });
/** A rollback flag: on unless set to false (the legacy variable =0). */
const rollback = (env, doc) => D({ type: "bool", default: true, env, daemonEnv: env, doc: `${doc} Rollback: false, then restart.` });

export const SCHEMA = {
  "user.name": { type: "string", env: "DINOBOT_NAME", answer: true, doc: "What your bots call you (asked once at install)." },

  "network.port": { type: "int", min: 1, max: 65535, env: "DINOBOT_PORT", answer: true, doc: "Daemon port. Default: 6767, else the next free one." },
  "network.tailnetAddress": { type: "string", env: "DINOBOT_TAILNET_ADDRESS", answer: true, doc: "Tailscale address to listen on, `IP[,name]` (shared Mac, route A). Default: from `tailscale`." },
  "network.tailscaleBin": { type: "string", env: "DINOBOT_TAILSCALE_BIN", answer: true, doc: "Your own Tailscale CLI (shared Mac, route B)." },
  "network.tailscaleSocket": { type: "string", env: "DINOBOT_TAILSCALE_SOCKET", answer: true, doc: "Its tailscaled socket (route B)." },
  "network.windowsTailscale": { type: "string", env: "DINOBOT_WINDOWS_TAILSCALE", doc: "WSL: path of Windows' tailscale.exe." },

  "service.manager": { type: "enum", values: ["auto", "systemd", "launchd", "none"], default: "auto", answer: true, doc: "What keeps the daemon running (`--service`). auto: systemd on Linux, launchd on macOS." },
  "service.herdr": { type: "bool", default: true, answer: true, doc: "Run the herdr terminal server for bot workers (`--no-herdr` = false)." },

  "setup.extras": { type: "list", values: ["coordinator", "import"], answer: true, doc: "Extras ticked at setup: `coordinator` (starter bot), `import` (past chats). Default: coordinator." },
  "setup.signInHere": { type: "bool", default: false, answer: true, doc: "Sign in to an AI provider in the terminal instead of on the phone." },

  "pairing.qr": { type: "enum", values: ["ticket", "ticket+password"], env: "DINOBOT_PAIRING_QR", doc: "What the pairing code carries: a one-use ticket, or also the password (apps older than build 12). Default: lib/product.json `pairingQr`." },
  "pairing.openQrImage": { type: "bool", default: true, env: "DINOBOT_NO_OPEN", invert: true, doc: "Open the QR picture in an image viewer (never over SSH)." },

  "install.pathLink": { type: "bool", default: true, env: "DINOBOT_NO_PATH_LINK", invert: true, doc: "Put `dinobot` on PATH (~/.local/bin link)." },

  "update.keepAppOld": { type: "bool", default: false, env: "DINOBOT_KEEP_APP_OLD", doc: "Keep the old app as a whole folder (app.old) instead of previous.tar.zst (one more release)." },

  "engines.claudeCode.runtime": { type: "enum", values: ["sdk", "tui"], default: "sdk", env: "DINOBOT_CC_RUNTIME", daemonEnv: "DINOBOT_CC_RUNTIME", doc: "Claude Code bots: Agent SDK sessions (sdk) or the TUI in herdr (tui, the rollback)." },
  "engines.claudeCode.bin": { type: "string", env: "DINOBOT_CLAUDE_BIN", doc: "The `claude` CLI to use. Default: found on PATH." },
  "engines.claudeCode.configDir": { type: "string", env: "DINOBOT_CLAUDE_CONFIG_DIR", doc: "Claude Code's config folder (sign-in). Default: CLAUDE_CONFIG_DIR, else ~/.claude." },
  "engines.claudeCode.plan": { type: "enum", values: ["pro", "max"], env: "DINOBOT_CLAUDE_PLAN", doc: "Your Claude subscription, for model defaults. Default: pro." },
  "engines.pi.dir": { type: "string", env: "DINOBOT_PI_DIR", doc: "This install's own pi folder (sign-ins, packages). Default: DINOBOT_HOME/pi." },
  "engines.pi.useMyModels": { type: "bool", default: false, daemonEnv: "PASEO_PI_MODELS_DIR", doc: "Use my pi's models: bots' pi follows your own pi (engines.pi.myDir) for sign-ins, models.json, provider packages and the Scoped list. Off: this install keeps its own." },
  "engines.pi.myDir": { type: "string", doc: "Your own pi folder, followed when engines.pi.useMyModels is on. Default: ~/.pi/agent." },

  "herdr.shortSockets": { type: "bool", default: false, env: "DINOBOT_HERDR_SHORT_SOCKETS", doc: "Force short herdr socket paths (long home paths on macOS)." },

  "daemon.directE2ee": { type: "enum", values: ["required", "optional"], default: "required", daemonEnv: "PASEO_DIRECT_E2EE", doc: "Direct sockets from other machines must be end-to-end encrypted. optional: also plaintext (not recommended)." },
  "daemon.trustLoopback": { type: "enum", values: ["auto", "true", "false"], default: "auto", daemonEnv: "PASEO_TRUST_LOOPBACK", doc: "Treat TCP from 127.0.0.1 as this machine. auto: false behind a userspace tailscaled, else true." },

  // Paseo daemon: rollback flags of the sync and upload work. Each is on by default.
  "daemon.sync.compactV2": rollback("PASEO_COMPACT_V2", "Compact v2 stream frames for clients that support them."),
  "daemon.sync.compressedFrames": rollback("PASEO_COMPRESSED_FRAMES", "Compressed WebSocket frames for clients that support them."),
  "daemon.sync.zstdFrames": rollback("PASEO_ZSTD_FRAMES", "zstd frame compression (with compressedFrames)."),
  "daemon.sync.priority": rollback("PASEO_PRIORITY_SYNC", "Priority sync: short rows first, lanes by importance."),
  "daemon.sync.cursors": rollback("PASEO_SYNC_CURSORS", "Sync cursors (R9): a reconnecting phone fetches only what it missed."),
  "daemon.sync.constrainedLanes": rollback("PASEO_CONSTRAINED_LANES", "Constrained mode (R11): urgent lanes first while the phone reports a poor link."),
  "daemon.uploads.acks": rollback("PASEO_UPLOAD_ACKS", "Acknowledged uploads with offset resume (R11)."),
  "daemon.dictation.opus": rollback("PASEO_DICTATION_OPUS", "Opus-compressed dictation audio from the phone."),
  "daemon.sudoApproval": rollback("PASEO_SUDO_APPROVAL", "Sudo approval: `dinobot sudo -- <command>` asks the paired app for the sudo password (a card with Approve and Deny)."),
  "daemon.pluginHost": D({ type: "enum", values: ["inprocess", "child"], default: "inprocess", env: "PASEO_PLUGIN_HOST", daemonEnv: "PASEO_PLUGIN_HOST", doc: "Where prebuilt plugins run (R13). child: every plugin compiled and run in a child process (the rollback)." }),

  // Paseo daemon: tuning. Unset = the daemon's built-in value.
  "daemon.priority.lingerMs": D({ type: "int", min: 0, env: "PASEO_PRIORITY_LINGER_MS", daemonEnv: "PASEO_PRIORITY_LINGER_MS", doc: "Priority sync: how long a stream frame may wait to be merged (0: never merged)." }),
  "daemon.priority.lowWaterBytes": D({ type: "int", min: 0, env: "PASEO_PRIORITY_LOW_WATER_BYTES", daemonEnv: "PASEO_PRIORITY_LOW_WATER_BYTES", doc: "Priority sync: socket buffer below which the next lane is sent." }),
  "daemon.providerRefreshTimeoutMs": D({ type: "int", min: 1, env: "PASEO_PROVIDER_REFRESH_TIMEOUT_MS", daemonEnv: "PASEO_PROVIDER_REFRESH_TIMEOUT_MS", doc: "How long a provider (model list) refresh may take." }),
  "daemon.git.fetchIntervalMs": D({ type: "int", min: 1, env: "PASEO_GIT_FETCH_INTERVAL_MS", daemonEnv: "PASEO_GIT_FETCH_INTERVAL_MS", doc: "Background `git fetch` interval for workspaces." }),
  "daemon.schedules.runLimitMs": D({ type: "int", min: 1, env: "PASEO_SCHEDULE_RUN_LIMIT_MS", daemonEnv: "PASEO_SCHEDULE_RUN_LIMIT_MS", doc: "Longest a scheduled run may take. Default: 2 hours." }),
  "daemon.primaryLanAddress": D({ type: "string", env: "PASEO_PRIMARY_LAN_IP", daemonEnv: "PASEO_PRIMARY_LAN_IP", doc: "The LAN address offered for pairing, instead of the detected one." }),

  // Dictation and local speech. Unset = the daemon's built-in value.
  "dictation.autoCommitSeconds": D({ type: "number", min: 0, env: "PASEO_DICTATION_AUTO_COMMIT_SECONDS", daemonEnv: "PASEO_DICTATION_AUTO_COMMIT_SECONDS", doc: "Dictation: seconds of speech before a chunk is committed." }),
  "dictation.autoCommitMaxSeconds": D({ type: "number", min: 0, env: "PASEO_DICTATION_AUTO_COMMIT_MAX_SECONDS", daemonEnv: "PASEO_DICTATION_AUTO_COMMIT_MAX_SECONDS", doc: "Dictation: longest chunk before a forced commit." }),
  "dictation.commitQuietMs": D({ type: "number", min: 0, env: "PASEO_DICTATION_COMMIT_QUIET_MS", daemonEnv: "PASEO_DICTATION_COMMIT_QUIET_MS", doc: "Dictation: quiet time that commits a chunk." }),
  "dictation.resumeGraceMs": D({ type: "number", min: 0, env: "PASEO_DICTATION_RESUME_GRACE_MS", daemonEnv: "PASEO_DICTATION_RESUME_GRACE_MS", doc: "Dictation: how long a dropped stream may resume." }),
  "dictation.silencePeakThreshold": D({ type: "int", min: 0, env: "PASEO_DICTATION_SILENCE_PEAK_THRESHOLD", daemonEnv: "PASEO_DICTATION_SILENCE_PEAK_THRESHOLD", doc: "Dictation: audio peak below which a chunk counts as silence. Default: 300." }),
  "dictation.transcriptionPrompt": D({ type: "string", env: "PASEO_DICTATION_TRANSCRIPTION_PROMPT", daemonEnv: "PASEO_DICTATION_TRANSCRIPTION_PROMPT", doc: "Dictation: the instruction given to a cloud transcription model." }),
  "dictation.blockMinSeconds": D({ type: "number", min: 0, env: "PASEO_DICTATION_BLOCK_MIN_SECONDS", daemonEnv: "PASEO_DICTATION_BLOCK_MIN_SECONDS", doc: "Local dictation: shortest block sent to the model." }),
  "dictation.blockMaxSeconds": D({ type: "number", min: 0, env: "PASEO_DICTATION_BLOCK_MAX_SECONDS", daemonEnv: "PASEO_DICTATION_BLOCK_MAX_SECONDS", doc: "Local dictation: longest block sent to the model." }),
  "dictation.blockPauseMs": D({ type: "number", min: 0, env: "PASEO_DICTATION_BLOCK_PAUSE_MS", daemonEnv: "PASEO_DICTATION_BLOCK_PAUSE_MS", doc: "Local dictation: pause that ends a block." }),
  "dictation.batchCommitEverySeconds": D({ type: "number", min: 0, env: "PASEO_STT_BATCH_COMMIT_EVERY_SECONDS", daemonEnv: "PASEO_STT_BATCH_COMMIT_EVERY_SECONDS", doc: "Batch speech-to-text: seconds between commits." }),
  "dictation.localDevice": D({ type: "enum", values: ["cpu", "cuda"], default: "cpu", env: "PASEO_STT_PROVIDER", daemonEnv: "PASEO_STT_PROVIDER", doc: "Local dictation: run the model on the CPU or an NVIDIA GPU (cuda)." }),
  "dictation.cudaLibraryPath": D({ type: "string", env: "PASEO_STT_CUDA_LIBRARY_PATH", daemonEnv: "PASEO_STT_CUDA_LIBRARY_PATH", doc: "Local dictation on cuda: library folders of the GPU sherpa-onnx build and the CUDA runtime." }),

  // Bots plugin and engines.
  "bots.autoResume": rollback("DINOBOT_AUTO_RESUME", "Record rate limits, resume bots and workers after the reset, show \"Paused: rate limit\" (RL1)."),
  "bots.scheduler": D({ type: "enum", values: ["in-service", "systemd"], default: "in-service", env: "DINOBOT_SCHEDULER", daemonEnv: "DINOBOT_SCHEDULER", doc: "Who runs bot schedules (R16). systemd: the plugin runs none (the rollback; run `bot-schedule migrate --undo` first)." }),
  "bots.dm.hopCap": D({ type: "int", min: 1, env: "BOT_DM_HOP_CAP", daemonEnv: "BOT_DM_HOP_CAP", doc: "bot-dm: most replies in one thread before it is refused." }),
  "bots.dm.pairCap": D({ type: "int", min: 1, env: "BOT_DM_PAIR_CAP", daemonEnv: "BOT_DM_PAIR_CAP", doc: "bot-dm: most recent messages between two bots before it is refused." }),
  "engines.idleMinutes": D({ type: "number", min: 0, default: 15, aliases: { never: 0, off: 0, no: 0, false: 0 }, env: "DINOBOT_ENGINE_IDLE_MINUTES", daemonEnv: "DINOBOT_ENGINE_IDLE_MINUTES", doc: "Minutes an idle engine runs before it is stopped (R14). 0: never (the rollback)." }),
  "engines.claudeCode.sdkDir": D({ type: "string", env: "DINOBOT_CLAUDE_SDK_DIR", daemonEnv: "DINOBOT_CLAUDE_SDK_DIR", doc: "Where the Claude Agent SDK is installed. Default: the one setup fetched." }),
  "engines.pi.bin": D({ type: "string", env: "DINOBOT_PI_BIN", daemonEnv: "DINOBOT_PI_BIN", doc: "The pi binary bots run. Default: found on PATH." }),
  "engines.agy.bin": D({ type: "string", env: "AGY_BIN", daemonEnv: "AGY_BIN", doc: "The Antigravity CLI. Default: agy's own install folder." }),
  "engines.codex.bin": D({ type: "string", env: "CODEX_BIN", daemonEnv: "CODEX_BIN", doc: "The OpenAI Codex CLI. Default: ~/.local/bin/codex, then PATH." }),
  "optchat.busyWaitMs": D({ type: "int", min: 0, env: "OPTCHAT_BUSY_WAIT_MS", daemonEnv: "OPTCHAT_BUSY_WAIT_MS", doc: "optchat: how long a starting bot waits for a busy profile. Default: 10000." }),
  "optchat.searchProviders": D({ type: "list", env: "OPTCHAT_SEARCH_PROVIDERS", daemonEnv: "OPTCHAT_SEARCH_PROVIDERS", doc: "optchat: web search providers, in order (`all`: the package's list)." }),

  "retention.mediaDays": { type: "int", min: 0, default: 90, doc: "Days media is kept (0 = forever)." },
  "retention.logDays": { type: "int", min: 0, default: 14, doc: "Days dated daemon logs are kept (0 = forever)." },
};

/** Top-level sections and the keys config.json may have besides the schema's (none yet). */
const SECTIONS = new Set(Object.keys(SCHEMA).map((k) => k.split(".")[0]));

/** The dotted keys of a nested object: {a:{b:1}} -> [["a.b", 1]]. Arrays are values. */
export function flatten(obj, prefix = "") {
  const out = [];
  for (const [k, v] of Object.entries(obj ?? {})) {
    const key = prefix ? `${prefix}.${k}` : k;
    if (v && typeof v === "object" && !Array.isArray(v) && !(key in SCHEMA)) out.push(...flatten(v, key));
    else out.push([key, v]);
  }
  return out;
}

/** {"a.b": 1} -> {a:{b:1}} */
export function unflatten(flat) {
  const out = {};
  for (const [key, v] of Object.entries(flat)) {
    const parts = key.split(".");
    let o = out;
    for (const p of parts.slice(0, -1)) o = o[p] ??= {};
    o[parts.at(-1)] = v;
  }
  return out;
}

const TRUE = new Set(["1", "true", "yes", "on"]);
const FALSE = new Set(["0", "false", "no", "off", ""]);

/**
 * A value for `key`, from JSON (config.json, answers file) or from a string (env, `config set`).
 * -> {ok: true, value} | {ok: false, error}
 */
export function coerce(key, raw, { fromString = typeof raw === "string" } = {}) {
  const s = SCHEMA[key];
  if (!s) return { ok: false, error: `unknown setting "${key}"` };
  const bad = (what) => ({ ok: false, error: `${key}: ${what} (got ${JSON.stringify(raw)})` });
  switch (s.type) {
    case "string":
      if (typeof raw !== "string" || !raw.trim()) return bad("expected a non-empty string");
      return { ok: true, value: raw.trim() };
    case "int":
    case "number": {
      const alias = fromString && s.aliases ? s.aliases[String(raw).trim().toLowerCase()] : undefined;
      const n = alias !== undefined ? alias : fromString ? (String(raw).trim() === "" ? NaN : Number(String(raw).trim())) : raw;
      if (s.type === "int" ? !Number.isInteger(n) : typeof n !== "number" || !Number.isFinite(n)) return bad(s.type === "int" ? "expected a whole number" : "expected a number");
      if (s.min !== undefined && n < s.min) return bad(`expected at least ${s.min}`);
      if (s.max !== undefined && n > s.max) return bad(`expected at most ${s.max}`);
      return { ok: true, value: n };
    }
    case "bool": {
      if (typeof raw === "boolean") return { ok: true, value: raw };
      if (!fromString) return bad("expected true or false");
      const v = String(raw).trim().toLowerCase();
      if (TRUE.has(v)) return { ok: true, value: true };
      if (FALSE.has(v)) return { ok: true, value: false };
      return bad("expected true or false");
    }
    case "enum": {
      const v = typeof raw === "boolean" ? String(raw) : typeof raw === "string" ? raw.trim().toLowerCase() : raw;
      if (!s.values.includes(v)) return bad(`expected one of ${s.values.join(", ")}`);
      return { ok: true, value: v };
    }
    case "list": {
      const arr = Array.isArray(raw) ? raw : typeof raw === "string" ? raw.split(",") : null;
      if (!arr || arr.some((x) => typeof x !== "string")) return bad("expected a list of strings");
      const v = [...new Set(arr.map((x) => x.trim()).filter(Boolean))];
      const unknown = s.values ? v.filter((x) => !s.values.includes(x)) : [];
      if (unknown.length) return bad(`unknown item ${unknown.join(", ")}; expected ${s.values.join(", ")}`);
      return { ok: true, value: v };
    }
    default:
      return bad(`no type ${s.type}`);
  }
}

/**
 * Checks a config document (config.json or an answers file). -> {values: {"a.b": v}, errors: [..]}
 * Unknown keys are errors (a typo must not be silently ignored). `answersOnly`: only keys marked
 * `answer` (an answers file), plus "$schema"/"version".
 */
export function validateConfig(doc, { answersOnly = false } = {}) {
  const values = {};
  const errors = [];
  if (!doc || typeof doc !== "object" || Array.isArray(doc)) return { values, errors: ["expected a JSON object"] };
  if (doc.version !== undefined && doc.version !== CONFIG_VERSION) errors.push(`version: expected ${CONFIG_VERSION} (got ${JSON.stringify(doc.version)})`);
  const sections = Object.keys(doc).filter((k) => k !== "version" && k !== "$schema");
  for (const k of sections) if (!SECTIONS.has(k) && !(k in SCHEMA)) errors.push(`unknown section "${k}"`);
  for (const [key, raw] of flatten(doc)) {
    if (key === "version" || key === "$schema" || !SECTIONS.has(key.split(".")[0])) continue;
    if (!(key in SCHEMA)) {
      errors.push(`unknown setting "${key}"`);
      continue;
    }
    if (answersOnly && !SCHEMA[key].answer) {
      errors.push(`"${key}" cannot be set in an answers file`);
      continue;
    }
    const r = coerce(key, raw, { fromString: false });
    if (r.ok) values[key] = r.value;
    else errors.push(r.error);
  }
  return { values, errors };
}

/** key -> legacy env name, and back. */
export const LEGACY_ENV = Object.fromEntries(Object.entries(SCHEMA).filter(([, s]) => s.env).map(([k, s]) => [s.env, k]));
