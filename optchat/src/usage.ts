import { randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import type { AssistantMessage, Usage } from '@earendil-works/pi-ai';
import type { SessionEntry } from '@earendil-works/pi-coding-agent';
import { record } from './cache.ts';
import { appendJson } from './memory.ts';

export type UsageRole = 'main' | 'subagent' | 'compactor' | 'import';
export const ranges = ['This session', 'Last hour', 'Today', 'Last 7 days', 'All time'] as const;
export type UsageRange = (typeof ranges)[number];
export interface UsageEntry {
  id?: string;
  date: string;
  role: UsageRole;
  model: string;
  provider?: string;
  session?: string;
  runId?: string;
  usage: Usage;
}
const nonnegative = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n) && n >= 0;
function validUsage(value: unknown): value is Usage {
  if (!record(value) || !record(value.cost)) return false;
  const cost = value.cost;
  return (
    ['input', 'output', 'cacheRead', 'cacheWrite', 'totalTokens'].every(k => nonnegative(value[k])) &&
    ['input', 'output', 'cacheRead', 'cacheWrite', 'total'].every(k => nonnegative(cost[k]))
  );
}
function validEntry(value: unknown): value is UsageEntry {
  return (
    record(value) &&
    typeof value.date === 'string' &&
    Number.isFinite(Date.parse(value.date)) &&
    ['main', 'subagent', 'compactor', 'import'].includes(String(value.role)) &&
    typeof value.model === 'string' &&
    ['id', 'provider', 'session', 'runId'].every(k => value[k] === undefined || typeof value[k] === 'string') &&
    validUsage(value.usage)
  );
}
export function emptyUsage(): Usage {
  return {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
}
export function addUsage(total: Usage, usage: Usage) {
  for (const key of ['input', 'output', 'cacheRead', 'cacheWrite', 'totalTokens'] as const) total[key] += usage[key];
  for (const key of ['input', 'output', 'cacheRead', 'cacheWrite', 'total'] as const) total.cost[key] += usage.cost[key];
}

/**
 * DinoBot's one usage ledger (DINOBOT_HOME/data/ledger/usage-<yyyy-mm>.jsonl; format in the data
 * root's README.md). The daemon writes each turn's main usage there; OptChat adds what no engine total
 * includes (compaction, sub-agents, imports), and its usage page reads the ledger, so the app's meter
 * and this page show one figure. Null outside DinoBot (no DINOBOT_HOME or no PASEO_AGENT_ID).
 */
export interface SharedLedger {
  dir: string;
  chat: string;
  bot: string | null;
}
export function sharedLedger(cwd: string, env: NodeJS.ProcessEnv = process.env): SharedLedger | null {
  const home = env.DINOBOT_HOME?.trim();
  const chat = env.PASEO_AGENT_ID?.trim();
  if (!home || !chat) return null;
  const real = (p: string) => {
    try {
      return realpathSync(p);
    } catch {
      return p;
    }
  };
  const botsRoot = real(env.PASEO_BOTS_ROOT?.trim() || join(home, 'data', 'bots'));
  const dir = real(cwd);
  return { dir: join(home, 'data', 'ledger'), chat, bot: dirname(dir) === botsRoot ? basename(dir) : null };
}
interface SharedRow {
  id?: unknown;
  ts?: unknown;
  chat?: unknown;
  bot?: unknown;
  engine?: unknown;
  model?: unknown;
  role?: unknown;
  session?: unknown;
  input?: unknown;
  output?: unknown;
  cacheRead?: unknown;
  cacheWrite?: unknown;
  costUsd?: unknown;
}
const n = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : 0);
function fromShared(r: SharedRow): UsageEntry | null {
  if (typeof r.ts !== 'string' || !Number.isFinite(Date.parse(r.ts))) return null;
  const role = ['main', 'subagent', 'compactor', 'import'].includes(String(r.role)) ? (r.role as UsageRole) : 'main';
  const usage = emptyUsage();
  usage.input = n(r.input);
  usage.output = n(r.output);
  usage.cacheRead = n(r.cacheRead);
  usage.cacheWrite = n(r.cacheWrite);
  usage.totalTokens = usage.input + usage.output + usage.cacheRead + usage.cacheWrite;
  usage.cost.total = n(r.costUsd);
  return {
    id: typeof r.id === 'string' ? r.id : undefined,
    date: r.ts,
    role,
    model: typeof r.model === 'string' ? r.model : 'unknown model',
    provider: typeof r.engine === 'string' ? r.engine : undefined,
    session: typeof r.session === 'string' ? r.session : undefined,
    usage,
  };
}

/** One profile's ledger. Stable message IDs make resume/backfill idempotent. */
export class UsageLedger {
  readonly entries: UsageEntry[] = [];
  private invalid = 0;
  private readonly ids = new Set<string>();
  private readonly cursors = new Map<string, number>();
  private readonly file: string;
  constructor(
    directory: string,
    private readonly shared: SharedLedger | null = null,
  ) {
    this.file = join(directory, 'usage.jsonl');
    const contents = existsSync(this.file) ? readFileSync(this.file, 'utf8') : '';
    for (const line of contents.split('\n')) {
      if (!line.trim()) continue;
      try {
        const entry: unknown = JSON.parse(line);
        if (!validEntry(entry)) {
          this.invalid++;
          continue;
        }
        if (entry.id && this.ids.has(entry.id)) continue;
        this.entries.push(entry);
        if (entry.id) this.ids.add(entry.id);
      } catch {
        this.invalid++;
      }
    }
    if (contents && !contents.endsWith('\n')) appendFileSync(this.file, '\n');
  }
  get warnings() {
    return this.invalid ? [`${this.invalid} unreadable usage records excluded; totals may be incomplete.`] : [];
  }
  add(entry: UsageEntry) {
    if (!validEntry(entry)) {
      this.invalid++;
      return;
    }
    if (entry.id && this.ids.has(entry.id)) return;
    appendJson(this.file, entry);
    this.entries.push(entry);
    if (entry.id) this.ids.add(entry.id);
    // Main replies are in the engine's totals, which the daemon writes to the shared ledger.
    if (this.shared && entry.role !== 'main') this.addShared(entry, this.shared);
  }
  private addShared(entry: UsageEntry, shared: SharedLedger) {
    mkdirSync(shared.dir, { recursive: true, mode: 0o700 });
    appendJson(join(shared.dir, `usage-${entry.date.slice(0, 7)}.jsonl`), {
      v: 1,
      id: `optchat:${entry.id ?? randomUUID()}`,
      ts: entry.date,
      chat: shared.chat,
      bot: shared.bot,
      engine: entry.provider ?? 'pi',
      model: entry.model,
      role: entry.role,
      session: entry.session ?? null,
      input: entry.usage.input,
      output: entry.usage.output,
      cacheRead: entry.usage.cacheRead,
      cacheWrite: entry.usage.cacheWrite,
      costUsd: entry.usage.cost.total,
      source: 'optchat',
    });
  }
  /** This bot's lines in the shared ledger (every chat of the bot), in file order. */
  private sharedEntries(shared: SharedLedger): UsageEntry[] {
    let names: string[] = [];
    try {
      names = readdirSync(shared.dir).filter(f => /^usage-\d{4}-\d{2}(\..+)?\.jsonl$/.test(f)).sort();
    } catch {
      return [];
    }
    const out: UsageEntry[] = [];
    const seen = new Set<string>();
    for (const name of names) {
      const lines = readFileSync(join(shared.dir, name), 'utf8').split('\n');
      lines.pop(); // a line cut short by a crash has no newline yet
      for (const line of lines) {
        if (!line.trim()) continue;
        try {
          const r = JSON.parse(line) as SharedRow;
          if (r.chat !== shared.chat && (shared.bot === null || r.bot !== shared.bot)) continue;
          const e = fromShared(r);
          if (!e || (e.id && seen.has(e.id))) continue;
          if (e.id) seen.add(e.id);
          out.push(e);
        } catch {
          this.invalid++;
        }
      }
    }
    return out;
  }
  compression(message: AssistantMessage, role: 'compactor' | 'import', session: string) {
    this.add({
      id: randomUUID(),
      date: new Date().toISOString(),
      role,
      session,
      provider: message.provider,
      model: message.model,
      usage: message.usage,
    });
  }
  backfill(entries: SessionEntry[], session: string, role: 'main' | 'subagent' = 'main', runId?: string) {
    const cursorKey = `${session}:${runId ?? ''}`;
    const cursor = this.cursors.get(cursorKey) ?? 0;
    for (const entry of entries.slice(cursor <= entries.length ? cursor : 0)) {
      // Pi forks preserve entry IDs/timestamps. Never count inherited responses twice.
      const id = `entry:${entry.id}:${entry.timestamp}`;
      if (entry.type === 'message') {
        const message = entry.message;
        if ((message.role === 'assistant' || message.role === 'toolResult') && message.usage)
          this.add({
            id,
            date: new Date(message.timestamp).toISOString(),
            role,
            session,
            runId,
            provider: message.role === 'assistant' ? message.provider : undefined,
            model: message.role === 'assistant' ? message.model : 'tool usage (model unavailable)',
            usage: message.usage,
          });
      } else if ((entry.type === 'usage' || entry.type === 'compaction' || entry.type === 'branch_summary') && entry.usage) {
        this.add({ id, date: entry.timestamp, role, session, runId, model: 'session overhead', usage: entry.usage });
      }
    }
    this.cursors.set(cursorKey, entries.length);
  }
  select(range: UsageRange, session: string, now = Date.now()) {
    const today = new Date(now);
    today.setHours(0, 0, 0, 0);
    const since =
      range === 'Last hour' ? now - 3600_000 : range === 'Today' ? today.getTime() : range === 'Last 7 days' ? now - 7 * 86400_000 : 0;
    const entries = this.shared ? this.sharedEntries(this.shared) : this.entries;
    return entries.filter(e =>
      range === 'This session' ? e.session === session : range === 'All time' || (Date.parse(e.date) >= since && Date.parse(e.date) <= now),
    );
  }
}

export function summarizeUsage(entries: UsageEntry[]) {
  const total = emptyUsage(),
    groups = new Map<string, { role: UsageRole; model: string; usage: Usage }>();
  for (const entry of entries) {
    // By model name alone: older compactor records lack a provider and must still land in the same row.
    const key = `${entry.role}:${entry.model}`;
    let group = groups.get(key);
    if (!group) {
      group = { role: entry.role, model: entry.model, usage: emptyUsage() };
      groups.set(key, group);
    }
    addUsage(group.usage, entry.usage);
    addUsage(total, entry.usage);
  }
  return { total, groups: [...groups.values()] };
}
