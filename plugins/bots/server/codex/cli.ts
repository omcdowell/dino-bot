/**
 * The OpenAI Codex CLI (`codex`) as the bots plugin runs it: where it is, its environment, version check,
 * error classification, and one-shot completions (`codex exec --ephemeral --json` for OptChat memory summaries).
 * Turns, models, and rate limits run through `codex app-server --stdio` (rpc.ts, session.ts, models.ts, usage-source.ts).
 *
 * Codex reads its own sign-in store (`$CODEX_HOME/auth.json`, default `~/.codex/auth.json`) written by `codex login`.
 * Nothing here reads, copies, or logs that file.
 */
import { execFile, spawn } from "node:child_process";
import { accessSync, constants, mkdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";

export type Env = Record<string, string | undefined>;

/** Minimum Codex CLI version with app-server v2, persistent threads/resume, and persistent reasoning effort. */
export const MIN_CODEX_VERSION = "0.175.0";

export function codexEnv(env: Env = process.env): Env {
  return { ...env };
}

/** Codex's own data folder (where auth and threads live): used as the usage card's account key. */
export function codexHome(env: Env = process.env): string {
  return env.CODEX_HOME?.trim() || join(env.HOME || homedir(), ".codex");
}

function executable(path: string): boolean {
  try {
    accessSync(path, constants.X_OK);
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

/**
 * The codex binary: CODEX_BIN when set, else ~/.local/bin/codex (a systemd unit's PATH often lacks it, and
 * user-local npm installs live here ahead of older /usr/local/bin installs), else PATH. Null: not installed.
 */
export function findCodex(env: Env = process.env): string | null {
  const given = env.CODEX_BIN?.trim();
  if (given) return executable(given) ? given : null;
  const home = env.HOME || homedir();
  const own = join(home, ".local", "bin", "codex");
  if (executable(own)) return own;
  for (const dir of (env.PATH ?? "").split(delimiter)) {
    if (!dir) continue;
    const candidate = join(dir, "codex");
    if (executable(candidate)) return candidate;
  }
  return null;
}

export function codexVersion(stdout: string): string | null {
  const match = /\b(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)\b/.exec(stdout);
  return match ? match[1]! : null;
}

export function versionAtLeast(version: string, minimum = MIN_CODEX_VERSION): boolean {
  const parse = (v: string) =>
    v
      .split("-")[0]!
      .split(".")
      .map((n) => Number.parseInt(n, 10) || 0);
  const a = parse(version);
  const b = parse(minimum);
  for (let i = 0; i < 3; i++) {
    const diff = (a[i] ?? 0) - (b[i] ?? 0);
    if (diff !== 0) return diff > 0;
  }
  return true;
}

export interface CodexStatus {
  bin: string | null;
  version: string | null;
  problem: string | null;
  warning: string | null;
}

/** Why codex cannot run bots, or null; `warning`: it runs, but is older than the release the engine expects. */
export async function codexStatus(env: Env = process.env): Promise<CodexStatus> {
  const bin = findCodex(env);
  if (!bin) {
    return {
      bin: null,
      version: null,
      problem:
        "Codex CLI (codex) is not installed on this computer, or not where the bots look for it (~/.local/bin/codex, PATH, or CODEX_BIN). Install `@openai/codex`, then sign in once with `codex login`.",
      warning: null,
    };
  }
  let version: string | null = null;
  try {
    const r = await runCodex(bin, ["--version"], { env: codexEnv(env), timeoutMs: 15_000 });
    version = codexVersion(r.stdout || r.stderr);
  } catch {
    // Non-fatal: binary exists, version output may be unavailable.
  }
  const warning =
    version && !versionAtLeast(version)
      ? `codex ${version} is older than ${MIN_CODEX_VERSION}; update it (\`npm install -g @openai/codex\`) for the latest app-server and persistent features.`
      : null;
  return { bin, version, problem: null, warning };
}

export interface RunResult {
  stdout: string;
  stderr: string;
  code: number | null;
}

export function runCodex(
  bin: string,
  args: string[],
  options: { env: Env; cwd?: string; timeoutMs: number; input?: string; signal?: AbortSignal },
): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    if (options.input === undefined) {
      execFile(
        bin,
        args,
        {
          env: options.env as NodeJS.ProcessEnv,
          cwd: options.cwd,
          timeout: options.timeoutMs,
          maxBuffer: 16 * 1024 * 1024,
          signal: options.signal,
          killSignal: "SIGTERM",
        },
        (error, stdout, stderr) => {
          const code = (error as { code?: unknown } | null)?.code;
          if (error && typeof code !== "number") return reject(error);
          resolve({ stdout: String(stdout), stderr: String(stderr), code: typeof code === "number" ? code : 0 });
        },
      );
      return;
    }
    const child = spawn(bin, args, {
      env: options.env as NodeJS.ProcessEnv,
      cwd: options.cwd,
      stdio: ["pipe", "pipe", "pipe"],
      signal: options.signal,
    });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => child.kill("SIGTERM"), options.timeoutMs);
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ stdout, stderr, code });
    });
    child.stdin.on("error", () => {});
    child.stdin.end(options.input);
  });
}

export type CodexFailure = "auth" | "quota" | "missing" | "other";

export function classify(text: string): CodexFailure {
  if (
    /sign.?in|log.?in|log.?out|unauthorized|unauthenticated|not authenticated|authentication token|refresh token|token (?:expired|invalid)|re-?authenticate|credentials|\b401\b/i.test(
      text,
    )
  ) {
    return "auth";
  }
  if (/rate.?limit|usage.?limit|spend.?limit|quota|too many requests|session.?budget|\b429\b|hit your limit/i.test(text)) {
    return "quota";
  }
  if (/ENOENT|not installed/i.test(text)) return "missing";
  return "other";
}

export class CodexError extends Error {
  constructor(
    readonly kind: CodexFailure,
    message: string,
  ) {
    super(message);
    this.name = "CodexError";
  }
}

export interface CodexExecUsage {
  input: number;
  cacheRead: number;
  output: number;
}

export interface CodexExecResult {
  text: string;
  usage?: CodexExecUsage;
}

/**
 * Parses `codex exec --json` JSONL output into the final assistant message and token usage.
 * OpenAI Responses API `input_tokens` includes `cached_input_tokens`, so uncached `input` subtracts cache reads.
 */
export function parseCodexExecJson(stdout: string): { text: string; usage?: CodexExecUsage; error?: string } {
  let text = "";
  let usage: CodexExecUsage | undefined;
  let error: string | undefined;
  for (const line of stdout.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) continue;
    let event: Record<string, unknown>;
    try {
      event = JSON.parse(trimmed) as Record<string, unknown>;
    } catch {
      continue;
    }
    const type = event.type;
    if (type === "item.completed" && event.item && typeof event.item === "object") {
      const item = event.item as Record<string, unknown>;
      if (item.type === "agent_message" && typeof item.text === "string") {
        text = item.text;
      }
    } else if (type === "turn.completed" && event.usage && typeof event.usage === "object") {
      const u = event.usage as Record<string, unknown>;
      const rawIn = typeof u.input_tokens === "number" ? u.input_tokens : 0;
      const cacheRead = typeof u.cached_input_tokens === "number" ? u.cached_input_tokens : 0;
      const output = typeof u.output_tokens === "number" ? u.output_tokens : 0;
      usage = { input: Math.max(0, rawIn - cacheRead), cacheRead, output };
    } else if (type === "turn.failed" && event.error && typeof event.error === "object") {
      const e = event.error as Record<string, unknown>;
      if (typeof e.message === "string") error = e.message;
    } else if (type === "error" && typeof event.message === "string") {
      error = event.message;
    }
  }
  return { text, ...(usage ? { usage } : {}), ...(error ? { error } : {}) };
}

/**
 * One-shot text completion through `codex exec --ephemeral --json` for OptChat memory summaries.
 * Runs read-only in an empty profile folder, leaves no thread on disk, and sends the prompt on stdin.
 */
export async function codexComplete(options: {
  prompt: string;
  model?: string;
  effort?: string;
  cwd: string;
  env?: Env;
  signal?: AbortSignal;
  timeoutMs?: number;
}): Promise<CodexExecResult> {
  const env = options.env ?? process.env;
  const bin = findCodex(env);
  if (!bin) throw new CodexError("missing", "codex is not installed");
  mkdirSync(options.cwd, { recursive: true, mode: 0o700 });
  const args = [
    "exec",
    "--ephemeral",
    "--skip-git-repo-check",
    "-s",
    "read-only",
    "--json",
    ...(options.model ? ["-m", options.model] : []),
    ...(options.effort ? ["-c", `model_reasoning_effort=${JSON.stringify(options.effort)}`] : []),
    "-",
  ];
  const r = await runCodex(bin, args, {
    env: codexEnv(env),
    cwd: options.cwd,
    timeoutMs: options.timeoutMs ?? 10 * 60_000,
    input: options.prompt,
    signal: options.signal,
  });
  const parsed = parseCodexExecJson(r.stdout);
  if (parsed.error) {
    throw new CodexError(classify(parsed.error), parsed.error);
  }
  if (r.code !== 0 && !parsed.text.trim()) {
    const why = (r.stderr || r.stdout).trim().slice(0, 500) || `codex exec exited with ${r.code}`;
    throw new CodexError(classify(why), why);
  }
  if (!parsed.text.trim()) {
    const why = r.stderr.trim().slice(0, 500) || "codex exec returned no text";
    throw new CodexError(classify(why), why);
  }
  return { text: parsed.text, ...(parsed.usage ? { usage: parsed.usage } : {}) };
}
