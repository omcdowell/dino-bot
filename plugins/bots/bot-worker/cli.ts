/**
 * bot-worker: record which bot launched which herdr worker, so the Bots sidebar can show
 * "waiting for workers". Writes the launch registry read by server/workers.ts.
 */
import { execFileSync } from "node:child_process";
import { parseArgs } from "node:util";
import { exitAfterFlush } from "../server/cli-exit.ts";
import {
  LAUNCH_ID_RE,
  MAX_AGE_MS,
  SESSION_ID_RE,
  WORKER_RE,
  appendRegistry,
  defaultRegistryPath,
  defaultWorkersRoot,
  herdrCli,
  lastReport,
  latestLaunches,
  readRegistry,
  resolveWorker,
  type HerdrAgent,
  type LaunchRecord,
  type WorkerEngineKind,
} from "../server/workers.ts";
import { herdrErrorReader, sessionErrorReader, type ErrorReader } from "../server/worker-errors.ts";

export const USAGE = `Usage: bot-worker <command> [options]

Record herdr workers a bot launches, so its sidebar row shows "waiting for workers" while each
worker is busy in herdr and until it reports (bot-dm --kind report) and goes idle, goes idle
without reporting, or its pane closes. A worker that reported mid-job and works again counts again.

  bot-worker add <name> [--pane <id>] [--bot <bot>] [--session <file>] [--launch-id <id>]
                 [--since <iso time>] [--engine pi|cc|agy|codex] [--session-id <id>] [--minutes <n>]
      Run by launch.sh after the first prompt (by the bot only for a worker it started by hand). An
      add for a worker whose open launch has the same pane (and no other --launch-id) is that launch
      again: the earlier fields and start time are kept unless given anew. The launcher
      is the caller's PASEO_AGENT_ID; outside a Paseo agent, give --bot. --pane defaults to the
      pane herdr reports for <name>. --session: the worker's session file (absolute path; launch.sh
      gives the Claude Code transcript, which herdr does not report), read to tell a stall.
      --launch-id and --since (launch.sh): an id for this launch and when it started, taken before
      \`herdr agent start\`, so an error on the very first turn still counts as this launch's.
      --engine and --session-id: what resuming the worker needs. --minutes (launch.sh): the time
      estimate; a Claude Code worker waiting on a background job longer than that (default 30)
      counts as stalled.
  bot-worker done <name>      stop counting <name> (e.g. the bot no longer waits on it); also
                              clears a "stalled" worker (stopped on an error without reporting)
  bot-worker list [--all]     workers in the registry and their state: running, blocked, stalled
                              (with the error), unknown (--all: include finished)

Registry: $XDG_STATE_HOME/bot-dm/launches.jsonl (default ~/.local/state/bot-dm/launches.jsonl).
Prints one JSON line. Exit 0 ok, 2 usage error.`;

export type Deps = {
  env: NodeJS.ProcessEnv;
  now: () => Date;
  out: (line: string) => void;
  err: (line: string) => void;
  /** Pane of a live herdr agent, or null. */
  paneOf: (name: string) => string | null;
  listHerdr: () => Promise<HerdrAgent[]>;
  /** The error an idle worker stopped on (default: its session file only; main() adds the pane). */
  readError?: ErrorReader;
};

const BOT_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
/** Herdr pane id, e.g. `w5:p2` or `w73:pA`: herdr goes on to letters after p9. */
export const PANE_RE = /^[A-Za-z0-9]+:p[A-Za-z0-9]+$/;

class UsageError extends Error {}

export async function run(argv: string[], deps: Deps): Promise<number> {
  try {
    return await runInner(argv, deps);
  } catch (error) {
    if (error instanceof UsageError) {
      deps.err(`bot-worker: ${error.message}\n\n${USAGE}`);
      return 2;
    }
    throw error;
  }
}

async function runInner(argv: string[], deps: Deps): Promise<number> {
  const { values: opt, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      pane: { type: "string" },
      bot: { type: "string" },
      session: { type: "string" },
      "launch-id": { type: "string" },
      since: { type: "string" },
      engine: { type: "string" },
      "session-id": { type: "string" },
      minutes: { type: "string" },
      all: { type: "boolean" },
      help: { type: "boolean", short: "h" },
    },
  });
  if (opt.help) {
    deps.out(USAGE);
    return 0;
  }
  const [command, name, ...extra] = positionals;
  const registry = defaultRegistryPath(deps.env);
  const ts = deps.now().toISOString();

  if (command === "add" || command === "done") {
    if (!name || extra.length) throw new UsageError(`${command} takes one worker name`);
    if (!WORKER_RE.test(name)) throw new UsageError(`bad worker name: ${name}`);
  }

  if (command === "add") {
    const agent = deps.env.PASEO_AGENT_ID || null;
    const bot = opt.bot ?? null;
    if (bot !== null && !BOT_RE.test(bot)) throw new UsageError(`bad bot name: ${bot}`);
    if (!agent && !bot) throw new UsageError("not inside a Paseo agent: say which bot launched the worker with --bot <bot>");
    const pane = opt.pane ?? deps.paneOf(name);
    if (pane !== null && !PANE_RE.test(pane)) throw new UsageError(`bad pane id: ${pane}`);
    const session = opt.session || null;
    if (session !== null && !session.startsWith("/")) throw new UsageError(`--session must be an absolute path: ${session}`);
    const id = opt["launch-id"] ?? null;
    if (id !== null && !LAUNCH_ID_RE.test(id)) throw new UsageError(`bad launch id: ${id}`);
    const since = opt.since ?? null;
    if (since !== null && (!/^\d{4}-\d\d-\d\dT/.test(since) || Number.isNaN(Date.parse(since)))) throw new UsageError(`--since must be an ISO time: ${since}`);
    if (since !== null && Date.parse(since) > Date.parse(ts)) throw new UsageError(`--since is after now: ${since}`);
    const engine = opt.engine ?? null;
    if (engine !== null && engine !== "pi" && engine !== "cc" && engine !== "agy" && engine !== "codex") {
      throw new UsageError("--engine must be pi, cc, agy or codex");
    }
    const sessionId = opt["session-id"] ?? null;
    if (sessionId !== null && !SESSION_ID_RE.test(sessionId)) throw new UsageError(`bad session id: ${sessionId}`);
    const minutes = opt.minutes ?? null;
    if (minutes !== null && !/^[1-9]\d{0,5}$/.test(minutes)) throw new UsageError(`--minutes must be a positive whole number: ${minutes}`);
    const given = {
      v: 1 as const,
      type: "launch" as const,
      ts,
      worker: name,
      pane,
      agent,
      bot,
      ...(session ? { session } : {}),
      ...(id ? { id } : {}),
      ...(since ? { since: new Date(since).toISOString() } : {}),
      ...(engine ? { engine: engine as WorkerEngineKind } : {}),
      ...(sessionId ? { sessionId } : {}),
      ...(minutes ? { minutes: Number(minutes) } : {}),
    };
    const record = sameLaunch(given, await readRegistry(registry).catch(() => []), Date.parse(ts));
    appendRegistry(registry, record);
    deps.out(JSON.stringify({ ok: true, ...record, ...(pane ? {} : { warning: "no herdr pane found; matched by name only" }) }));
    return 0;
  }

  if (command === "done") {
    appendRegistry(registry, { v: 1, type: "done", ts, worker: name! });
    deps.out(JSON.stringify({ ok: true, type: "done", worker: name, ts }));
    return 0;
  }

  if (command === "list") {
    const agents = await deps.listHerdr().catch(() => null);
    const now = deps.now().getTime();
    const workersRoot = defaultWorkersRoot(deps.env);
    const readError = deps.readError ?? sessionErrorReader;
    const rows = [];
    for (const { launch, doneAt } of latestLaunches(await readRegistry(registry))) {
      const report = await lastReport(workersRoot, launch.worker).catch(() => null);
      const view = await resolveWorker(launch, { now, doneAt, reportAt: report?.at ?? null, reportStatus: report?.status ?? null, agents, readError });
      if (opt.all || view.state !== "finished") rows.push({ ...view, agent: launch.agent ?? null, bot: launch.bot ?? null });
    }
    deps.out(JSON.stringify({ ok: true, herdr: agents ? "ok" : "unavailable", workers: rows }));
    return 0;
  }

  throw new UsageError(command ? `unknown command: ${command}` : "missing command");
}

/**
 * An `add` for a worker whose latest launch is still open (no `done`, not expired) in the same pane, without a
 * different launch id, is the same launch again (launch.sh registers; a bot that then ran a bare
 * `bot-worker add <name>` as well, 2026-12-11): the earlier record's fields stay unless given anew, and its start
 * time stays, so the bare record never drops session, engine or minutes. Anything else is a new launch.
 */
function sameLaunch(given: LaunchRecord, records: Awaited<ReturnType<typeof readRegistry>>, now: number): LaunchRecord {
  const latest = latestLaunches(records).find((l) => l.launch.worker === given.worker);
  if (!latest || latest.doneAt !== null || now - Date.parse(latest.launch.ts) > MAX_AGE_MS) return given;
  const prior = latest.launch;
  if (!given.pane || prior.pane !== given.pane || (given.id && prior.id && given.id !== prior.id)) return given;
  const merged: Record<string, unknown> = { ...prior };
  for (const [key, value] of Object.entries(given)) if (value !== null && value !== undefined) merged[key] = value;
  if (!merged.since) merged.since = prior.ts;
  // Same key order as a fresh record, so the registry reads the same.
  const order = ["v", "type", "ts", "worker", "pane", "agent", "bot", "cwd", "session", "id", "since", "engine", "sessionId", "minutes"];
  const out: Record<string, unknown> = {};
  for (const key of order) if (key in merged && (merged[key] !== null || key === "pane" || key === "agent" || key === "bot")) out[key] = merged[key];
  return out as LaunchRecord;
}

/** Real process wiring, used by bin/bot-worker.mjs. */
export async function main(): Promise<never> {
  const env = process.env;
  const exit = await run(process.argv.slice(2), {
    env,
    now: () => new Date(),
    out: (line) => process.stdout.write(`${line}\n`),
    err: (line) => process.stderr.write(`${line}\n`),
    paneOf: (name) => {
      try {
        const out = execFileSync(env.PASEO_BOTS_HERDR || "herdr", ["agent", "get", name], {
          encoding: "utf8",
          env,
          timeout: 3000,
          stdio: ["ignore", "pipe", "ignore"],
        });
        return JSON.parse(out)?.result?.agent?.pane_id ?? null;
      } catch {
        return null;
      }
    },
    listHerdr: herdrCli(env),
    readError: herdrErrorReader(env),
  });
  return exitAfterFlush(exit);
}
