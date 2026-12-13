/**
 * Rate-limit auto-resume (RL1): the daemon resumes bots and herdr workers that a rate limit stopped, once it resets.
 * It replaces an external watchdog that guessed the same from transcripts.
 *
 * State: one file, `$DINOBOT_HOME/state/limits.json`, keyed by what actually limits us, not by agent:
 *   - through a proxy that names a consumer, that consumer and window (`proxy:<consumer>:<window>`), from the 429's own text
 *     (`Consumer "<name>" quota exceeded (seven_day)`);
 *   - otherwise the engine and account (`claude-code:default`, `pi:default`, `agy:default`).
 * Entry: `{ until, source, waiting, attempts }`; `waiting` holds `bot:<name>` and `worker:<name>`.
 *
 * Recorded by `hit` from the three places that already see the 429 (no transcript is read here): an engine's turn end
 * with failure kind "rate-limit" (Claude Code, Antigravity: their providers), pi's failed turn (the daemon's
 * `agent.turn_ended` hook), and the worker notifier's stalled worker (server/worker-notify.ts).
 *
 * Reset time: the engine's `retryAt`, else the account's usage source asked once (no model call), else 1 h, doubling
 * per failed probe, at most 6 h. At `until` ONE agent is resumed as a probe; a 429 meanwhile pushes `until` out
 * again; after PROBE_MS without one (or a bot's turn that completes) the rest follow STAGGER_MS apart. An agent is
 * resumed once per reset: it is taken off `waiting` when resumed and comes back only with a new 429. The file is
 * written on every change, so a daemon restart picks up where it was.
 *
 * Rollback: DINOBOT_AUTO_RESUME=0 (nothing is recorded, resumed or shown).
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { dinobotHome } from "./data-root.mjs";

export const HOUR_MS = 60 * 60 * 1000;
export const BACKOFF_FIRST_MS = HOUR_MS;
export const BACKOFF_MAX_MS = 6 * HOUR_MS;
/** A probe that has seen no 429 for this long counts as through. */
export const PROBE_MS = 3 * 60 * 1000;
export const STAGGER_MS = 30 * 1000;
export const TICK_MS = 15 * 1000;

export const autoResumeEnabled = (env: NodeJS.ProcessEnv = process.env) => env.DINOBOT_AUTO_RESUME !== "0";
export const limitsPath = (env: NodeJS.ProcessEnv = process.env) => join(dinobotHome(env), "state", "limits.json");

/** A failure's words that mean a rate limit, plan quota or usage limit (not an outage or a 5xx). */
export function isRateLimit(message: string | null | undefined): boolean {
  return !!message && /\b429\b|rate.?limit|usage limit|too many requests|quota exceeded|exceeded quota|resource.?exhausted|hit your limit/i.test(message);
}

/** The engines' account names in keys: a bot and a worker on the same engine share a login. */
export type LimitEngine = "claude-code" | "pi" | "agy" | "codex";

/**
 * What limits us, from the 429's text: a proxy that names a consumer gives its consumer and window; anything else is the engine's
 * account (`account` defaults to "default": one login per engine on a host).
 */
export function limitKey(message: string, direct: { engine: LimitEngine; account?: string }): string {
  const m = /Consumer\s+\\?["']([^"'\\]+)\\?["']\s+(?:quota exceeded|exceeded quota)\s*\(([A-Za-z0-9_-]+)\)/i.exec(message);
  if (m) return `proxy:${m[1]}:${m[2]}`;
  return `${direct.engine}:${direct.account ?? "default"}`;
}

/** Wait after `attempts` failed probes when no reset time is known: 1 h, 2 h, 4 h, then 6 h. */
export function backoffMs(attempts: number): number {
  return Math.min(BACKOFF_MAX_MS, BACKOFF_FIRST_MS * 2 ** Math.max(0, attempts));
}

export interface LimitEntry {
  until: string;
  /** Where `until` came from: engine (its retry time), usage (the usage source), backoff. */
  source: "engine" | "usage" | "backoff";
  waiting: string[];
  /** Failed probes so far. */
  attempts: number;
  /** The agent resumed first after `until`; `ok` once it got through. */
  probe?: { agent: string; at: string; ok?: boolean };
  /** The last resume after the probe (stagger). */
  lastAt?: string;
}

export interface LimitsState {
  v: 1;
  limits: Record<string, LimitEntry>;
  /** Per agent, the time of the last failure taken (a worker's same error read again is not a new hit). */
  seen: Record<string, string>;
}

export interface LimitsOptions {
  path: string;
  /** Resumes one agent; false: it cannot be (gone, finished), and it is dropped. */
  resume: (agent: string, key: string) => Promise<boolean>;
  /** The account's reset time from its usage source (ISO), or null. Never a model call. */
  resetOf?: (key: string, agent: string) => Promise<string | null>;
  now?: () => number;
  log?: (line: string) => void;
  probeMs?: number;
  staggerMs?: number;
}

const empty = (): LimitsState => ({ v: 1, limits: {}, seen: {} });

export class Limits {
  private readonly o: LimitsOptions;
  private readonly now: () => number;
  private state: LimitsState;
  private chain: Promise<unknown> = Promise.resolve();
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(options: LimitsOptions) {
    this.o = options;
    this.now = options.now ?? Date.now;
    this.state = this.load();
  }

  private load(): LimitsState {
    try {
      const raw = JSON.parse(readFileSync(this.o.path, "utf8"));
      if (raw?.v === 1 && raw.limits && typeof raw.limits === "object") return { v: 1, limits: raw.limits, seen: raw.seen ?? {} };
    } catch {
      // none yet, or unreadable: start empty
    }
    return empty();
  }

  private save(): void {
    try {
      mkdirSync(dirname(this.o.path), { recursive: true, mode: 0o700 });
      const tmp = `${this.o.path}.tmp`;
      writeFileSync(tmp, `${JSON.stringify(this.state, null, 2)}\n`, { mode: 0o600 });
      renameSync(tmp, this.o.path);
    } catch (error) {
      this.o.log?.(`limits: cannot write ${this.o.path}: ${(error as Error).message}`);
    }
  }

  /** One change at a time (hits and ticks both await). */
  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.chain.then(fn, fn);
    this.chain = next.catch(() => {});
    return next;
  }

  private async untilFor(key: string, agent: string, attempts: number, retryAt?: string | null): Promise<Pick<LimitEntry, "until" | "source">> {
    const now = this.now();
    if (retryAt && Date.parse(retryAt) > now) return { until: new Date(Date.parse(retryAt)).toISOString(), source: "engine" };
    const reset = await this.o.resetOf?.(key, agent).catch(() => null);
    if (reset && Date.parse(reset) > now) return { until: new Date(Date.parse(reset)).toISOString(), source: "usage" };
    return { until: new Date(now + backoffMs(attempts)).toISOString(), source: "backoff" };
  }

  /**
   * `agent` (`bot:<name>` | `worker:<name>`) stopped on a rate limit of `key`. `at`: when the failure was written
   * (a re-read of the same failure is ignored); `retryAt`: when the engine says to try again.
   */
  hit(key: string, agent: string, opts: { retryAt?: string | null; at?: string | null } = {}): Promise<void> {
    return this.serial(async () => {
      const now = this.now();
      if (opts.at) {
        const seen = this.state.seen[agent];
        if (seen && Date.parse(seen) >= Date.parse(opts.at)) return;
        this.state.seen[agent] = opts.at;
      }
      const entry = this.state.limits[key];
      if (!entry) {
        this.state.limits[key] = { ...(await this.untilFor(key, agent, 0, opts.retryAt)), waiting: [agent], attempts: 0 };
        this.o.log?.(`limits: ${agent} paused on ${key} until ${this.state.limits[key]!.until} (${this.state.limits[key]!.source})`);
        this.save();
        return;
      }
      const add = (a: string, front = false) => {
        if (entry.waiting.includes(a)) return;
        if (front) entry.waiting.unshift(a);
        else entry.waiting.push(a);
      };
      const resumedAt = entry.probe ? Date.parse(entry.probe.at) : NaN;
      const stale = opts.at && Number.isFinite(resumedAt) && Date.parse(opts.at) < resumedAt;
      if (now < Date.parse(entry.until) || stale) {
        add(agent);
        if (opts.retryAt && Date.parse(opts.retryAt) > Date.parse(entry.until)) Object.assign(entry, { until: new Date(Date.parse(opts.retryAt)).toISOString(), source: "engine" });
      } else {
        // Past the reset and limited again: the probe (or a resume after it) failed. Push `until` out.
        if (entry.probe) add(entry.probe.agent, true);
        add(agent);
        entry.attempts += 1;
        delete entry.probe;
        delete entry.lastAt;
        Object.assign(entry, await this.untilFor(key, agent, entry.attempts, opts.retryAt));
        this.o.log?.(`limits: ${key} still limited (${agent}); next try ${entry.until} (${entry.source}, attempt ${entry.attempts})`);
      }
      this.save();
    });
  }

  /** A bot's turn completed: if it was a probe, the limit is through. */
  ok(agent: string): void {
    void this.serial(async () => {
      for (const entry of Object.values(this.state.limits)) {
        if (entry.probe?.agent === agent && !entry.probe.ok) {
          entry.probe.ok = true;
          this.save();
        }
      }
    });
  }

  /** When the agent's limit resets, if it is waiting on one. */
  pausedUntil(agent: string): string | null {
    let best: string | null = null;
    for (const entry of Object.values(this.state.limits)) {
      if (entry.waiting.includes(agent) && (!best || entry.until > best)) best = entry.until;
    }
    return best;
  }

  snapshot(): LimitsState {
    return JSON.parse(JSON.stringify(this.state));
  }

  /** Resumes what is due: a probe at `until`, then the rest STAGGER_MS apart once it is through. */
  tick(): Promise<void> {
    return this.serial(async () => {
      const probeMs = this.o.probeMs ?? PROBE_MS;
      const staggerMs = this.o.staggerMs ?? STAGGER_MS;
      for (const [key, entry] of Object.entries(this.state.limits)) {
        const now = this.now();
        if (now < Date.parse(entry.until)) continue;
        if (!entry.probe) {
          const agent = entry.waiting.shift();
          if (!agent) {
            delete this.state.limits[key];
            this.save();
            continue;
          }
          entry.probe = { agent, at: new Date(now).toISOString() };
          this.save(); // before the resume: a restart mid-resume does not resume it twice
          const resumed = await this.resumeOne(agent, key);
          if (!resumed) delete entry.probe; // gone: the next one is the probe
          else this.o.log?.(`limits: ${key} reset; probing with ${agent}`);
          this.save();
          continue;
        }
        if (!entry.probe.ok && now - Date.parse(entry.probe.at) >= probeMs) entry.probe.ok = true;
        if (!entry.probe.ok) continue;
        const last = Date.parse(entry.lastAt ?? entry.probe.at);
        if (!entry.waiting.length) {
          this.o.log?.(`limits: ${key} cleared`);
          delete this.state.limits[key];
          this.save();
          continue;
        }
        if (now - last < staggerMs) continue;
        const agent = entry.waiting.shift()!;
        entry.lastAt = new Date(now).toISOString();
        this.save();
        if (await this.resumeOne(agent, key)) this.o.log?.(`limits: ${key}: resumed ${agent}`);
      }
    });
  }

  private async resumeOne(agent: string, key: string): Promise<boolean> {
    try {
      return await this.o.resume(agent, key);
    } catch (error) {
      this.o.log?.(`limits: resume ${agent} failed: ${(error as Error).message}`);
      return false;
    }
  }

  start(tickMs = TICK_MS): void {
    if (this.timer) return;
    void this.tick();
    this.timer = setInterval(() => void this.tick(), tickMs);
    (this.timer as { unref?: () => void }).unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }
}
