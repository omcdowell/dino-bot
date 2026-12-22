/**
 * The Antigravity CLI (`agy`) as the bots plugin runs it: where it is, the environment it gets, and its one-shot
 * commands (`agy models`, `agy -p` for summaries, `agy -p /usage` for the quota card). Turns run through `agy acp`
 * (engine.ts, through the ACP engine session).
 *
 * agy keeps its own sign-in (Google OAuth) in its own store. Under systemd there is no keyring, so every agy this
 * plugin starts gets AGY_CLI_FORCE_FILE_TOKEN_STORAGE=true: agy reads its token file
 * (~/.gemini/antigravity-cli/antigravity-oauth-token), written by the owner's own `agy` sign-in. Nothing here reads,
 * copies or moves that token, and no Google API is called except through agy. AGY_CLI_DISABLE_AUTO_UPDATE=true: an
 * update never replaces the binary under a running bot.
 */
import { execFile, spawn } from "node:child_process";
import { accessSync, constants, mkdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";
import { agyVersion, MIN_AGY_VERSION, versionAtLeast } from "../engine/acp/antigravity";

export type Env = Record<string, string | undefined>;

/** The environment every agy child gets: the caller's, with agy's file token store and no self-update. */
export function agyEnv(env: Env = process.env): Env {
  return { ...env, AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "true", AGY_CLI_DISABLE_AUTO_UPDATE: "true" };
}

const executable = (path: string) => {
  try {
    accessSync(path, constants.X_OK);
    return statSync(path).isFile();
  } catch {
    return false;
  }
};

/**
 * The agy binary: AGY_BIN when set, else agy's own install folder (~/.local/bin/agy: a systemd unit's PATH lacks it),
 * else the first `agy` on PATH. Null: not installed.
 */
export function findAgy(env: Env = process.env): string | null {
  const given = env.AGY_BIN?.trim();
  if (given) return executable(given) ? given : null;
  const home = env.HOME || homedir();
  const own = join(home, ".local", "bin", "agy");
  if (executable(own)) return own;
  for (const dir of (env.PATH ?? "").split(delimiter)) {
    if (!dir) continue;
    const p = join(dir, "agy");
    if (executable(p)) return p;
  }
  return null;
}

/** Why agy cannot run bots, or null; `warning`: it runs, but is older than the release the engine needs. */
export async function agyStatus(env: Env = process.env): Promise<{ bin: string | null; version: string | null; problem: string | null; warning: string | null }> {
  const bin = findAgy(env);
  if (!bin) return { bin, version: null, problem: "Antigravity (agy) is not installed on this computer, or not where the bots look for it (~/.local/bin/agy, PATH, or AGY_BIN). Install it, then sign in once by running agy in a terminal.", warning: null };
  let version: string | null = null;
  try {
    version = agyVersion((await run(bin, ["--version"], { env: agyEnv(env), timeoutMs: 15_000 })).stdout);
  } catch {}
  const warning = version && !versionAtLeast(version) ? `agy ${version} is older than ${MIN_AGY_VERSION}; update it (agy update) for every model in ACP.` : null;
  return { bin, version, problem: null, warning };
}

interface RunResult {
  stdout: string;
  stderr: string;
  code: number | null;
}

/** Runs agy and collects its output; rejects on a spawn failure or the timeout (the child is killed). */
export function run(bin: string, args: string[], o: { env: Env; cwd?: string; timeoutMs: number; input?: string; signal?: AbortSignal }): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    if (o.input === undefined) {
      execFile(bin, args, { env: o.env as NodeJS.ProcessEnv, cwd: o.cwd, timeout: o.timeoutMs, maxBuffer: 16 * 1024 * 1024, signal: o.signal, killSignal: "SIGTERM" }, (error, stdout, stderr) => {
        const code = (error as { code?: unknown } | null)?.code;
        if (error && typeof code !== "number") return reject(error);
        resolve({ stdout: String(stdout), stderr: String(stderr), code: typeof code === "number" ? code : 0 });
      });
      return;
    }
    // stream-json: agy keeps the conversation open until stdin closes, so stdin closes once the result event came.
    const child = spawn(bin, args, { env: o.env as NodeJS.ProcessEnv, cwd: o.cwd, stdio: ["pipe", "pipe", "pipe"], signal: o.signal });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => child.kill("SIGTERM"), o.timeoutMs);
    child.stdout.on("data", (d) => {
      stdout += d;
      if (streamResult(stdout) && child.stdin.writable) child.stdin.end();
    });
    child.stderr.on("data", (d) => (stderr += d));
    child.on("error", (e) => {
      clearTimeout(timer);
      reject(e);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ stdout, stderr, code });
    });
    child.stdin.on("error", () => {});
    child.stdin.write(o.input);
  });
}

// ------------------------------------------------------------------ models

export interface AgyModel {
  /** agy's model value (`gemini-4-neon`): what ACP's model option and the app's picker take. */
  id: string;
  label: string;
  /** Its thinking levels (agy's combined slugs `<id>-<level>`), in agy's order; none: one slug, no level. */
  levels: Array<{ id: string; label: string }>;
}

const LEVEL_LABEL: Record<string, string> = { low: "Low", medium: "Medium", high: "High", xhigh: "Extra high", max: "Max" };
const LEVEL_ORDER = ["low", "medium", "high", "xhigh", "max"];

/**
 * `agy models` (one `<slug>\t<name>` per line) as models with their thinking levels: `gemini-4-neon-medium` "Gemini 4
 * Neon (Medium)" is level medium of gemini-4-neon "Gemini 4 Neon". A slug with no level is a model of its own.
 */
export function parseAgyModels(stdout: string): AgyModel[] {
  const out: AgyModel[] = [];
  for (const line of stdout.split("\n")) {
    const m = /^([a-z0-9][a-z0-9._-]*)\t(.+)$/.exec(line.trim());
    if (!m) continue;
    const [, slug, name] = m as unknown as [string, string, string];
    const level = LEVEL_ORDER.find((l) => slug.endsWith(`-${l}`));
    const labelled = /^(.*?)\s*\(([^)]*)\)\s*$/.exec(name);
    if (level && labelled && labelled[2]!.replace(/\s+/g, "").toLowerCase() === level) {
      const id = slug.slice(0, -level.length - 1);
      let model = out.find((o) => o.id === id);
      if (!model) out.push((model = { id, label: labelled[1]!, levels: [] }));
      model.levels.push({ id: level, label: LEVEL_LABEL[level] ?? labelled[2]! });
    } else out.push({ id: slug, label: name, levels: [] });
  }
  for (const o of out) o.levels.sort((a, b) => LEVEL_ORDER.indexOf(a.id) - LEVEL_ORDER.indexOf(b.id));
  return out;
}

/** The models this agy offers the signed-in account (`agy models`: no turn, no quota). */
export async function agyModels(env: Env = process.env): Promise<AgyModel[]> {
  const bin = findAgy(env);
  if (!bin) throw new Error("agy is not installed");
  const r = await run(bin, ["models"], { env: agyEnv(env), timeoutMs: 30_000 });
  const models = parseAgyModels(r.stdout);
  if (!models.length) throw new Error(`agy models listed none${r.stderr.trim() ? `: ${r.stderr.trim().slice(0, 300)}` : ""}`);
  return models;
}

/** agy's own slug for a model and level (`gemini-4-neon` + `medium`), as `agy -p --model` takes it. */
export function agySlug(model: string | undefined, level: string | undefined, catalogue: AgyModel[] | null): string | undefined {
  if (!model) return undefined;
  const m = catalogue?.find((c) => c.id === model);
  if (m && m.levels.length) {
    const pick = m.levels.find((l) => l.id === level) ?? m.levels.find((l) => l.id === "medium") ?? m.levels[0]!;
    return `${model}-${pick.id}`;
  }
  return model;
}

// ------------------------------------------------------------------ one-shot prompts (agy -p)

/** What `agy -p --output-format json` prints (agy 1.5.23). */
export interface AgyPrintResult {
  conversation_id?: string;
  status?: string;
  response?: string;
  error?: string;
  /** As agy counts it (its own store agrees): `input_tokens` without the cache reads, `output_tokens` with the thinking. */
  usage?: { input_tokens?: number; output_tokens?: number; thinking_tokens?: number; cache_read_tokens?: number; total_tokens?: number };
}

/** Longest prompt passed as an argument (Linux allows 128 KiB per argument); longer ones go on stdin (stream-json), as codex exec and pi take every prompt. */
const ARGV_PROMPT_BYTES = 100_000;

/**
 * One prompt through `agy -p`, text only: a new agy conversation in an empty folder (`cwd`), slash commands off, on
 * the given model slug. agy may still offer its tools; the prompt asks for text alone. Rejects with agy's own words.
 */
export async function agyPrint(o: { prompt: string; model?: string; cwd: string; env?: Env; signal?: AbortSignal; timeoutMs?: number }): Promise<{ text: string; result: AgyPrintResult }> {
  const env = o.env ?? process.env;
  const bin = findAgy(env);
  if (!bin) throw new AgyError("missing", "agy is not installed");
  mkdirSync(o.cwd, { recursive: true, mode: 0o700 });
  const timeoutMs = o.timeoutMs ?? 10 * 60_000;
  const base = ["--disable-slash-commands", ...(o.model ? ["--model", o.model] : [])];
  // A NUL byte (a tool's binary output in the memory, as Bitzer's run_command echo of an ELF file) cannot go in an
  // argument at all (Node refuses it), and tells the model nothing: it is dropped, for argv and stdin alike.
  const prompt = o.prompt.includes("\0") ? o.prompt.replaceAll("\0", "") : o.prompt;
  const long = Buffer.byteLength(prompt) > ARGV_PROMPT_BYTES;
  const args = long ? ["-p", "--input-format", "stream-json", "--output-format", "stream-json", ...base] : ["-p", prompt, "--output-format", "json", ...base];
  const input = long ? JSON.stringify({ event: "user", message: { content: prompt } }) + "\n" : undefined;
  const r = await run(bin, args, { env: agyEnv(env), cwd: o.cwd, timeoutMs, signal: o.signal, ...(input !== undefined ? { input } : {}) });
  const result = long ? streamResult(r.stdout) : parseJson(r.stdout);
  if (!result) throw new AgyError(classify(r.stderr || r.stdout), (r.stderr || r.stdout).trim().slice(0, 500) || `agy exited with ${r.code}`);
  if (result.status !== "SUCCESS") {
    const why = result.error || result.response || `agy returned ${result.status ?? "no status"}`;
    throw new AgyError(classify(why), why);
  }
  return { text: result.response ?? "", result };
}

function parseJson(stdout: string): AgyPrintResult | null {
  const s = stdout.trim();
  const at = s.indexOf("{");
  if (at < 0) return null;
  try {
    return JSON.parse(s.slice(at)) as AgyPrintResult;
  } catch {
    return null;
  }
}

/** The `result` event of a stream-json run, as `--output-format json` would print it. */
function streamResult(stdout: string): AgyPrintResult | null {
  let out: AgyPrintResult | null = null;
  for (const line of stdout.split("\n")) {
    try {
      const e = JSON.parse(line) as { event?: string; type?: string } & AgyPrintResult & { result?: AgyPrintResult };
      if (e.event === "result" || e.type === "result") out = e.result ?? e;
    } catch {}
  }
  return out;
}

export type AgyFailure = "auth" | "quota" | "missing" | "other";

/** What agy's words say went wrong. */
export function classify(text: string): AgyFailure {
  if (/sign.?in|log.?in|(?:signed|logged).?(?:in|out)|oauth|unauthenticated|not authenticated|credentials|token (?:expired|invalid)|re-?authenticate|\b401\b/i.test(text)) return "auth";
  if (/quota|rate.?limit|resource.?exhausted|\b429\b|limit reached|exceeded/i.test(text)) return "quota";
  if (/ENOENT|not installed/i.test(text)) return "missing";
  return "other";
}

export class AgyError extends Error {
  constructor(
    readonly kind: AgyFailure,
    message: string,
  ) {
    super(message);
  }
}

/** The account's agy data folder (where its token file lives): the usage card's account key. */
export function agyHome(env: Env = process.env): string {
  return env.ANTIGRAVITY_HOME?.trim() || join(env.HOME || homedir(), ".gemini", "antigravity-cli");
}
