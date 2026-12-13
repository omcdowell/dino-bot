/**
 * The daemon's side of rate-limit auto-resume (server/limits.ts): where 429s come from, how an agent is resumed, and
 * where a reset time is asked. index.server.ts builds one with `createLimitsHost` (null when DINOBOT_AUTO_RESUME=0).
 *
 * Resume:
 *   bot     one system DM through its normal inbox: `bot-dm <bot> --from worker:ratelimit-watchdog --kind resume
 *           --only-if-idle --text "[resumed after rate limit] …"`. Busy (exit 4) counts as resumed: it is running a
 *           turn already, which either gets through or hits the limit again (a new hit).
 *   worker  `herdr agent prompt <worker> "continue"` on the bots' herdr instance, unless its launch is done. Then its
 *           launch record is refreshed (`refreshLaunch`, as `bot-worker add <name>` would: same pane, session and id,
 *           a new `ts`), so a worker stopped longer than the registry's MAX_AGE_MS (48 h; a weekly quota lasts longer)
 *           counts as running again instead of "expired".
 */
import { execFile } from "node:child_process";
import { basename, dirname, resolve } from "node:path";
import { realDir } from "./data-root.mjs";
import { botDmBin, ulid } from "./bot-dm-send";
import { Limits, autoResumeEnabled, isRateLimit, limitKey, limitsPath, type LimitEngine } from "./limits";
import { appendRegistry, latestLaunches, readRegistry, type LaunchRecord } from "./workers";
import type { StallError } from "./worker-errors";
import type { EngineEvent } from "./engine/contract";
import type { UsageReport } from "@getpaseo/plugin/server/usage";

/** The system sender of the resume DM (bot-dm/policy.ts SYSTEM_SENDERS: may send --kind resume). */
export const RESUME_SENDER = "worker:ratelimit-watchdog";
export const RESUME_TEXT = "[resumed after rate limit] The rate limit that stopped your last turn has reset. Carry on with what you were doing.";
export const WORKER_PROMPT = "continue";
/** bot-dm's exit for --only-if-idle when the bot is busy. */
const EXIT_BUSY = 4;

type Run = (bin: string, args: string[], env: NodeJS.ProcessEnv) => Promise<number>;
const run: Run = (bin, args, env) =>
  new Promise((done) =>
    execFile(bin, args, { env, timeout: 30_000 }, (error) => {
      const code = error ? (typeof (error as { code?: unknown }).code === "number" ? (error as { code: number }).code : 1) : 0;
      done(code);
    }),
  );

export interface LimitsHostDeps {
  env: NodeJS.ProcessEnv;
  botsRoot: string;
  /** The bots' herdr instance (HerdrInstance.env). */
  herdrEnv: () => NodeJS.ProcessEnv;
  registryPath: string;
  /** The windows of a proxy that names a consumer (the add-on's usage reader), if the host has one. */
  proxyReport?: () => Promise<UsageReport>;
  /** A Claude Code bot's own plan windows (server/cc/usage-source.ts fetch). */
  ccReport?: (bot: string) => Promise<UsageReport>;
  /** A Codex bot's own plan windows (server/codex/usage-source.ts fetch). */
  codexReport?: (bot: string) => Promise<UsageReport>;
  log?: (line: string) => void;
  /** Tests: the command runner. */
  run?: Run;
  path?: string;
  now?: () => number;
  probeMs?: number;
  staggerMs?: number;
}

/** Which window a proxy's consumer 429 names, as usage reports call it. */
const WINDOW_IDS: Record<string, string[]> = { seven_day: ["seven_day", "weekly", "7d"], five_hour: ["five_hour", "session", "5h"] };

/** The latest future reset among the report's windows that are used up (or named `window`). */
export function resetFromReport(report: UsageReport, window: string | null, now: number): string | null {
  if (report.status !== "available") return null;
  const ids = window ? (WINDOW_IDS[window] ?? [window]) : null;
  const named = ids ? report.windows.filter((w) => ids.includes(w.id.toLowerCase())) : [];
  const full = report.windows.filter((w) => (w.usedPct ?? 0) >= 100 || w.label.endsWith("(blocked)"));
  const pick = named.length ? named : full;
  const times = pick.map((w) => w.resetsAt).filter((t): t is string => !!t && Date.parse(t) > now);
  return times.sort().at(-1) ?? null;
}

/** The launch again, as of `now`: `bot-worker add` with its pane, session and id (no `since`: the age counts from now). */
export function refreshLaunch(launch: LaunchRecord, now: number): LaunchRecord {
  const { since: _since, ...rest } = launch;
  return { ...rest, ts: new Date(now).toISOString() };
}

const engineOfWorker = (launch: Pick<LaunchRecord, "engine">): LimitEngine =>
  launch.engine === "cc" ? "claude-code" : launch.engine === "agy" ? "agy" : launch.engine === "codex" ? "codex" : "pi";

export interface LimitsHost {
  limits: Limits;
  /** A Claude Code or Antigravity bot's turn end (providers' onTurnEnd). */
  engineTurnEnd(engine: LimitEngine, bot: string, e: Extract<EngineEvent, { type: "turn.end" }>): void;
  /** The daemon's agent.turn_ended for a pi bot (its cwd is the bot folder). */
  piTurnEnd(cwd: string, outcome: { kind: string; error?: { message: string } }): void;
  /** worker-notify's rateLimited. */
  workerStalled(launch: LaunchRecord, error: StallError): Promise<string | null>;
  pausedBot(bot: string): string | null;
  pausedWorker(worker: string): string | null;
}

export function createLimitsHost(deps: LimitsHostDeps): LimitsHost | null {
  if (!autoResumeEnabled(deps.env)) return null;
  const exec = deps.run ?? run;
  const now = deps.now ?? Date.now;
  const log = deps.log ?? (() => {});

  const resumeBot = async (bot: string) => {
    const env = { ...deps.env };
    delete env.PASEO_AGENT_ID; // bot-dm takes --from worker:… only from outside a Paseo agent
    const args = [bot, "--from", RESUME_SENDER, "--kind", "resume", "--only-if-idle", "--id", ulid(now()), "--subject", "rate limit reset: resume", "--text", RESUME_TEXT];
    const code = await exec(botDmBin(deps.env), args, env);
    if (code !== 0 && code !== EXIT_BUSY) log(`limits: bot-dm ${bot} exited ${code}`);
    return code === 0 || code === EXIT_BUSY;
  };
  const resumeWorker = async (worker: string) => {
    const latest = latestLaunches(await readRegistry(deps.registryPath).catch(() => [])).find((l) => l.launch.worker === worker);
    if (!latest || latest.doneAt !== null) return false; // finished or unknown: nothing to resume
    const env = deps.herdrEnv();
    const code = await exec(env.PASEO_BOTS_HERDR || "herdr", ["agent", "prompt", worker, WORKER_PROMPT], env);
    if (code !== 0) {
      log(`limits: herdr agent prompt ${worker} exited ${code}`);
      return false;
    }
    try {
      appendRegistry(deps.registryPath, refreshLaunch(latest.launch, now()));
    } catch (error) {
      log(`limits: cannot refresh ${worker}'s launch: ${(error as Error).message}`);
    }
    return true;
  };

  const limits = new Limits({
    path: deps.path ?? limitsPath(deps.env),
    now,
    log,
    probeMs: deps.probeMs,
    staggerMs: deps.staggerMs,
    resume: (agent) => (agent.startsWith("bot:") ? resumeBot(agent.slice(4)) : agent.startsWith("worker:") ? resumeWorker(agent.slice(7)) : Promise.resolve(false)),
    resetOf: async (key, agent) => {
      if (key.startsWith("proxy:")) {
        if (!deps.proxyReport) return null;
        return resetFromReport(await deps.proxyReport(), key.split(":")[2] ?? null, now());
      }
      if (key.startsWith("claude-code:") && agent.startsWith("bot:") && deps.ccReport) {
        return resetFromReport(await deps.ccReport(agent.slice(4)), null, now());
      }
      if (key.startsWith("codex:") && agent.startsWith("bot:") && deps.codexReport) {
        return resetFromReport(await deps.codexReport(agent.slice(4)), null, now());
      }
      return null;
    },
  });

  const botOfCwd = (cwd: string): string | null => {
    const dir = realDir(resolve(cwd));
    return dirname(dir) === realDir(deps.botsRoot) ? basename(dir) : null;
  };

  return {
    limits,
    engineTurnEnd(engine, bot, e) {
      if (e.reason === "done") return limits.ok(`bot:${bot}`);
      if (e.reason !== "error") return;
      const message = e.error?.message ?? e.detail ?? "";
      if (e.error?.kind !== "rate-limit" && !isRateLimit(message)) return;
      void limits.hit(limitKey(message, { engine }), `bot:${bot}`, { retryAt: e.error?.retryAt ?? null });
    },
    piTurnEnd(cwd, outcome) {
      const bot = botOfCwd(cwd);
      if (!bot) return;
      if (outcome.kind === "completed") return limits.ok(`bot:${bot}`);
      if (outcome.kind !== "failed" || !isRateLimit(outcome.error?.message)) return;
      void limits.hit(limitKey(outcome.error!.message, { engine: "pi" }), `bot:${bot}`);
    },
    async workerStalled(launch, error) {
      if (!error.at) return null; // a pane line has no time: one error could not be told from the next
      await limits.hit(limitKey(error.message, { engine: engineOfWorker(launch) }), `worker:${launch.worker}`, { at: error.at });
      return limits.pausedUntil(`worker:${launch.worker}`);
    },
    pausedBot: (bot) => limits.pausedUntil(`bot:${bot}`),
    pausedWorker: (worker) => limits.pausedUntil(`worker:${worker}`),
  };
}
