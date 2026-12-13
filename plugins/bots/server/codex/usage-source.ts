/**
 * Plan usage / rate-limit card for Codex bots: a Paseo usage source backed by `codex app-server`
 * (`account/rateLimits/read`), with fallback to the rolling `account/rateLimits/updated` windows
 * recorded in each bot's `usage.json` ledger.
 *
 * Codex reads its own sign-in store (`$CODEX_HOME/auth.json`); nothing here reads, copies, or logs it.
 */
import { readdirSync, readFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { z } from "zod";
import {
  hashAccountKey,
  toneFromUsedPct,
  unavailable,
  windowFromUsedPct,
  type UsageDetail,
  type UsageReport,
  type UsageScope,
  type UsageSourceRegistration,
  type UsageWindow,
} from "@getpaseo/plugin/server/usage";
import { realDir } from "../data-root.mjs";
import { CODEX_PROVIDER_ID, engineOfProvider, readChatSetting } from "../../shared/engines";
import { classify, codexHome, findCodex, type Env } from "./cli";
import { connectCodexRpc, type CodexRpcOptions } from "./rpc";

export const CODEX_USAGE_SOURCE = CODEX_PROVIDER_ID;
const BOT_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const inputSchema = z.object({ bot: z.string().regex(BOT_NAME) }).strict();

export interface CodexRateLimitWindowWire {
  usedPercent?: unknown;
  windowDurationMins?: unknown;
  resetsAt?: unknown;
}

export interface CodexRateLimitSnapshotWire {
  limitId?: unknown;
  limitName?: unknown;
  primary?: CodexRateLimitWindowWire | null;
  secondary?: CodexRateLimitWindowWire | null;
  planType?: unknown;
  credits?: { hasCredits?: unknown; unlimited?: unknown; balance?: unknown } | null;
}

export interface CodexRateLimitsResponseWire {
  rateLimits?: CodexRateLimitSnapshotWire | null;
  rateLimitsByLimitId?: Record<string, CodexRateLimitSnapshotWire | undefined> | null;
}

export interface NormalizedRateLimit {
  kind: string;
  percentUsed: number;
  resetsAt?: string;
  windowMins?: number;
  label?: string;
}

function isoFromEpochSeconds(value: unknown): string | undefined {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return undefined;
  // Codex reports resetsAt as Unix seconds; guard against ms timestamps too.
  const ms = value > 1e12 ? value : value * 1000;
  return new Date(ms).toISOString();
}

function windowKindAndLabels(slot: "primary" | "secondary", mins: number | null, prefix: string): { kind: string; label: string; shortLabel: string; summary: boolean } {
  if (mins !== null && mins <= 360) {
    const hours = Math.max(1, Math.round(mins / 60));
    const period = `${hours}h`;
    return {
      kind: prefix ? `${prefix}:five_hour` : "five_hour",
      label: prefix ? `${prefix} · ${period}` : "Session",
      shortLabel: prefix ? `${prefix} ${period}` : period,
      summary: !prefix,
    };
  }
  if (mins !== null && mins >= 6 * 24 * 60) {
    return {
      kind: prefix ? `${prefix}:seven_day` : "seven_day",
      label: prefix ? `${prefix} · Weekly` : "Weekly",
      shortLabel: prefix ? `${prefix} wk` : "wk",
      summary: !prefix,
    };
  }
  const base = slot === "primary" ? "Session" : "Weekly";
  const short = slot === "primary" ? "5h" : "wk";
  return {
    kind: prefix ? `${prefix}:${slot}` : slot === "primary" ? "five_hour" : "seven_day",
    label: prefix ? `${prefix} · ${base}` : base,
    shortLabel: prefix ? `${prefix} ${short}` : short,
    summary: !prefix,
  };
}

/** Converts a Codex `RateLimitSnapshot` into normalized ledger rate-limit entries. */
export function rateLimitsFromSnapshot(snapshot: CodexRateLimitSnapshotWire | null | undefined, prefix = ""): NormalizedRateLimit[] {
  if (!snapshot || typeof snapshot !== "object") return [];
  const out: NormalizedRateLimit[] = [];
  for (const slot of ["primary", "secondary"] as const) {
    const w = snapshot[slot];
    if (!w || typeof w !== "object") continue;
    if (typeof w.usedPercent !== "number" || !Number.isFinite(w.usedPercent) || w.usedPercent < 0) continue;
    const mins = typeof w.windowDurationMins === "number" && Number.isFinite(w.windowDurationMins) && w.windowDurationMins > 0 ? w.windowDurationMins : null;
    const spec = windowKindAndLabels(slot, mins, prefix);
    const resetsAt = isoFromEpochSeconds(w.resetsAt);
    out.push({
      kind: spec.kind,
      percentUsed: Math.round(Math.min(100, w.usedPercent) * 10) / 10,
      ...(resetsAt ? { resetsAt } : {}),
      ...(mins !== null ? { windowMins: mins } : {}),
      label: spec.label,
    });
  }
  return out;
}

/** Maps a live `account/rateLimits/read` response to a Paseo `UsageReport`. */
export function codexUsageReport(response: CodexRateLimitsResponseWire, now = Date.now()): UsageReport {
  const snapshots: Array<{ prefix: string; snap: CodexRateLimitSnapshotWire }> = [];
  const byId = response.rateLimitsByLimitId;
  if (byId && typeof byId === "object" && Object.keys(byId).length > 0) {
    const entries = Object.entries(byId).filter((e): e is [string, CodexRateLimitSnapshotWire] => Boolean(e[1]));
    const multi = entries.length > 1;
    for (const [id, snap] of entries) {
      const name = typeof snap.limitName === "string" && snap.limitName.trim() ? snap.limitName.trim() : id;
      const prefix = multi && id !== "codex" ? name : "";
      snapshots.push({ prefix, snap });
    }
  } else if (response.rateLimits) {
    snapshots.push({ prefix: "", snap: response.rateLimits });
  }

  const windows: UsageWindow[] = [];
  const seen = new Set<string>();
  const details: UsageDetail[] = [];

  for (const { prefix, snap } of snapshots) {
    for (const slot of ["primary", "secondary"] as const) {
      const w = snap[slot];
      if (!w || typeof w !== "object") continue;
      if (typeof w.usedPercent !== "number" || !Number.isFinite(w.usedPercent) || w.usedPercent < 0) continue;
      const mins = typeof w.windowDurationMins === "number" && Number.isFinite(w.windowDurationMins) && w.windowDurationMins > 0 ? w.windowDurationMins : null;
      const spec = windowKindAndLabels(slot, mins, prefix);
      if (seen.has(spec.kind)) continue;
      seen.add(spec.kind);
      const resetsAt = isoFromEpochSeconds(w.resetsAt) ?? null;
      const past = resetsAt !== null && Date.parse(resetsAt) <= now;
      const used = past ? null : Math.round(Math.min(100, w.usedPercent) * 10) / 10;
      windows.push(
        windowFromUsedPct({
          id: spec.kind,
          label: spec.label,
          shortLabel: spec.shortLabel,
          summary: spec.summary,
          utilizationPct: used,
          resetsAt: past ? null : resetsAt,
          tone: toneFromUsedPct(used),
        }),
      );
    }
    if (typeof snap.planType === "string" && snap.planType && !details.some((d) => d.id === "plan")) {
      details.push({ id: "plan", label: "Plan", value: snap.planType });
    }
    if (snap.credits && typeof snap.credits.balance === "string" && snap.credits.balance && !details.some((d) => d.id === "credits")) {
      details.push({ id: "credits", label: "Credits", value: snap.credits.balance });
    }
  }

  if (!windows.length) {
    return unavailable({
      kind: "no_quota",
      detail: "Codex reported no plan rate-limit windows (they come with a ChatGPT subscription login).",
    });
  }
  return { status: "available", windows, balances: [], details };
}

interface LedgerFile {
  rateLimits?: Array<{ kind?: unknown; percentUsed?: unknown; resetsAt?: unknown }>;
  rateLimitsAt?: unknown;
}

function ledgerFallbackReport(usageFile: string, now: number): UsageReport | null {
  let ledger: LedgerFile;
  try {
    const raw = JSON.parse(readFileSync(usageFile, "utf8"));
    if (!raw || typeof raw !== "object") return null;
    ledger = raw as LedgerFile;
  } catch {
    return null;
  }
  const items = Array.isArray(ledger.rateLimits) ? ledger.rateLimits : [];
  const windows: UsageWindow[] = [];
  for (const r of items) {
    if (!r || typeof r.kind !== "string" || typeof r.percentUsed !== "number" || !Number.isFinite(r.percentUsed)) continue;
    const resetsAt = typeof r.resetsAt === "string" && Number.isFinite(Date.parse(r.resetsAt)) ? r.resetsAt : null;
    const past = resetsAt !== null && Date.parse(resetsAt) <= now;
    const used = past ? null : r.percentUsed;
    const isWeekly = r.kind.includes("seven_day") || r.kind.includes("weekly");
    windows.push(
      windowFromUsedPct({
        id: r.kind,
        label: isWeekly ? "Weekly" : r.kind === "five_hour" ? "Session" : r.kind,
        shortLabel: isWeekly ? "wk" : r.kind === "five_hour" ? "5h" : "",
        summary: r.kind === "five_hour" || r.kind === "seven_day",
        utilizationPct: used,
        resetsAt: past ? null : resetsAt,
        tone: toneFromUsedPct(used),
      }),
    );
  }
  if (!windows.length) return null;
  return { status: "available", windows, balances: [], details: [] };
}

export interface CodexUsageSourceOptions {
  botsRoot: string;
  botDir?: (bot: string) => string;
  env?: Env;
  now?: () => number;
  /** Test seam: fetches `account/rateLimits/read` payload directly. */
  readLimits?: () => Promise<CodexRateLimitsResponseWire>;
  rpcOptions?: CodexRpcOptions;
}

export function createCodexUsageSource(opts: CodexUsageSourceOptions): UsageSourceRegistration {
  const env = () => opts.env ?? process.env;
  const now = opts.now ?? Date.now;

  const botOf = (scope: UsageScope): string | null => {
    if (scope.kind !== "session" || scope.provider !== CODEX_PROVIDER_ID) return null;
    const cwd = scope.env.PASEO_AGENT_CWD;
    if (!cwd) return null;
    const dir = realDir(resolve(cwd));
    if (dirname(dir) !== realDir(opts.botsRoot)) return null;
    const bot = basename(dir);
    return BOT_NAME.test(bot) ? bot : null;
  };

  const anyCodexBot = (): string | null => {
    let names: string[] = [];
    try {
      names = readdirSync(opts.botsRoot)
        .filter((n) => BOT_NAME.test(n))
        .sort();
    } catch {
      return null;
    }
    for (const name of names) {
      try {
        const meta = JSON.parse(readFileSync(join(opts.botsRoot, name, ".bot.json"), "utf8")) as { chat?: unknown };
        const run = readChatSetting(meta.chat);
        if (run && engineOfProvider(run.provider)?.id === "codex") return name;
      } catch {
        // Ignore unreadable or non-JSON .bot.json.
      }
    }
    return null;
  };

  const fetchLimits =
    opts.readLimits ??
    (async () => {
      const bin = findCodex(env());
      if (!bin) throw new Error("Codex CLI (codex) is not installed on this computer.");
      const rpc = await connectCodexRpc({ env: env(), ...opts.rpcOptions });
      try {
        return await rpc.request<CodexRateLimitsResponseWire>("account/rateLimits/read", {}, 15_000);
      } finally {
        await rpc.close();
      }
    });

  return {
    id: CODEX_USAGE_SOURCE,
    label: "Codex",
    icon: "server/codex/codex.svg",
    input: inputSchema,
    async discover(scope) {
      const bot = scope.kind === "global" ? anyCodexBot() : botOf(scope);
      if (!bot) return [];
      return [
        {
          key: hashAccountKey(`${CODEX_USAGE_SOURCE}:${resolve(codexHome(env()))}`),
          label: "Codex",
          harness: "Codex",
          input: { bot },
        },
      ];
    },
    async fetch(raw) {
      const { bot } = inputSchema.parse(raw);
      try {
        const res = await fetchLimits();
        return codexUsageReport(res, now());
      } catch (error) {
        const message = (error as Error).message ?? String(error);
        if (opts.botDir) {
          const cached = ledgerFallbackReport(join(opts.botDir(bot), "usage.json"), now());
          if (cached) return cached;
        }
        if (classify(message) === "auth") {
          throw new Error("Codex sign-in expired or is missing: run `codex login` in a terminal on this computer and sign in again.");
        }
        throw new Error(message);
      }
    },
  };
}
