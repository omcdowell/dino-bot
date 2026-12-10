/**
 * The Antigravity quota card for bots on Antigravity: a Paseo usage source on `agy -p /usage --output-format json`.
 *
 * Refreshed only when the owner asks (`refresh: "manual"`: the card's refresh button): each `/usage` refreshes the
 * quota on Google's side, and Google publishes no safe polling interval, so there is no timer. Until the first
 * refresh the card says so. agy reads its own sign-in; nothing here touches the token.
 *
 * The answer's mapping (groups of buckets with a remaining fraction) is ported from Paseo's Antigravity plugin
 * (plugins/antigravity-provider/server/usage.ts, commit cfa453635, Apache-2.0).
 */
import { readdirSync, readFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { realDir } from "../data-root.mjs";
import { z } from "zod";
import { hashAccountKey, toneFromUsedPct, unavailable, windowFromUsedPct, type UsageReport, type UsageScope, type UsageSourceRegistration } from "@getpaseo/plugin/server/usage";
import { AGY_PROVIDER_ID, engineOfProvider, readChatSetting } from "../../shared/engines";
import { agyEnv, agyHome, classify, findAgy, run, type Env } from "./cli";

export const AGY_USAGE_SOURCE = AGY_PROVIDER_ID;
const BOT_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const inputSchema = z.object({ bot: z.string().regex(BOT_NAME) }).strict();

const answer = z.object({
  status: z.string(),
  error: z.string().optional(),
  response: z.string().optional(),
  command: z
    .object({
      name: z.literal("usage"),
      data: z.object({
        groups: z.array(
          z.object({
            name: z.string(),
            buckets: z.array(
              z.object({
                id: z.string().min(1),
                name: z.string(),
                window: z.string(),
                remaining_fraction: z.number().min(0).max(1).nullish(),
                reset_time: z.string().nullish(),
                disabled: z.boolean().optional(),
              }),
            ),
          }),
        ),
      }),
    })
    .optional(),
});

function windowLabel(name: string, window: string): string {
  if (window.trim().toLowerCase() === "5h") return "5h";
  return name.trim().replace(/(?:\s+Limit)?\s+Remaining$/i, "");
}
function shortWindow(window: string): string {
  const w = window.trim().toLowerCase();
  return w === "weekly" ? "wk" : w === "monthly" ? "mo" : window.trim();
}
// agy reports the Unix epoch as the reset time of a window nobody has used yet.
const resetTime = (v: string | null | undefined) => (!v || Date.parse(v) <= 0 ? null : v);
const groupLabel = (name: string) =>
  name
    .trim()
    .replace(/(?:^|\s+)models$/i, "")
    .trim();

/** agy's `/usage` answer as the card's windows. */
export function usageReport(stdout: string): UsageReport {
  const at = stdout.indexOf("{");
  const data = answer.parse(JSON.parse(at < 0 ? stdout : stdout.slice(at)));
  if (data.status !== "SUCCESS") {
    const message = data.error || data.response || `agy usage returned ${data.status}`;
    if (/GEMINI_API_KEY|api[ _-]?key/i.test(message)) return unavailable({ kind: "no_quota", detail: "Antigravity reports quota only for a Google sign-in; an API key has no plan quota." });
    throw new Error(classify(message) === "auth" ? "Antigravity sign-in expired: run agy in a terminal on this computer and sign in again." : message);
  }
  if (!data.command) throw new Error("agy did not return usage data");
  const groups = data.command.data.groups;
  const many = groups.length > 1;
  const windows = groups.flatMap((group) => {
    const g = groupLabel(group.name);
    return group.buckets.flatMap((b) => {
      if (!b.disabled && b.remaining_fraction == null) return [];
      const used = b.disabled ? null : (1 - b.remaining_fraction!) * 100;
      const period = shortWindow(b.window);
      return [
        windowFromUsedPct({
          id: b.id,
          label: [g, windowLabel(b.name, b.window), b.disabled ? "Disabled" : null].filter(Boolean).join(" · "),
          shortLabel: many && g ? `${g} ${period}` : period,
          summary: !b.disabled && b.window === "weekly",
          utilizationPct: used,
          resetsAt: b.disabled ? null : resetTime(b.reset_time),
          tone: used === null ? "default" : toneFromUsedPct(used),
        }),
      ];
    });
  });
  if (!windows.length) return unavailable({ kind: "no_quota", detail: "agy reported no quota windows." });
  return { status: "available", windows };
}

export interface AgyUsageSourceOptions {
  botsRoot: string;
  env?: Env;
  /** Test seam: runs `agy -p /usage --output-format json` and gives its stdout. */
  usage?: () => Promise<string>;
}

export function createAgyUsageSource(opts: AgyUsageSourceOptions): UsageSourceRegistration {
  const env = () => opts.env ?? process.env;
  const botOf = (scope: UsageScope): string | null => {
    if (scope.kind !== "session" || scope.provider !== AGY_PROVIDER_ID) return null;
    const cwd = scope.env.PASEO_AGENT_CWD;
    if (!cwd) return null;
    const dir = realDir(resolve(cwd));
    if (dirname(dir) !== realDir(opts.botsRoot)) return null;
    const bot = basename(dir);
    return BOT_NAME.test(bot) ? bot : null;
  };
  // The Usage sheet (scope "global"): the card is there while any bot in the bots folder runs on Antigravity.
  const anyAgyBot = (): string | null => {
    let names: string[] = [];
    try {
      names = readdirSync(opts.botsRoot).filter((n) => BOT_NAME.test(n)).sort();
    } catch {
      return null;
    }
    for (const name of names) {
      try {
        const run = readChatSetting((JSON.parse(readFileSync(join(opts.botsRoot, name, ".bot.json"), "utf8")) as { chat?: unknown }).chat);
        if (run && engineOfProvider(run.provider)?.id === "antigravity") return name;
      } catch {}
    }
    return null;
  };
  const fetchUsage =
    opts.usage ??
    (async () => {
      const bin = findAgy(env());
      if (!bin) throw new Error("Antigravity (agy) is not installed on this computer.");
      // An empty working folder: /usage is agy's own command and needs none.
      const r = await run(bin, ["-p", "/usage", "--output-format", "json"], { env: agyEnv(env()), cwd: agyHome(env()), timeoutMs: 18_000 }).catch(() => {
        throw new Error("Antigravity's usage command failed or timed out. Check that agy is signed in.");
      });
      return r.stdout;
    });
  return {
    id: AGY_USAGE_SOURCE,
    label: "Antigravity",
    icon: "server/agy/antigravity.svg",
    input: inputSchema,
    // Each /usage refreshes the quota on Google's side: only when the owner presses refresh.
    refresh: "manual",
    async discover(scope) {
      const bot = scope.kind === "global" ? anyAgyBot() : botOf(scope);
      if (!bot) return [];
      // One Google account per host (agy's own store): one card, whichever bot asks.
      return [{ key: hashAccountKey(`${AGY_USAGE_SOURCE}:${resolve(agyHome(env()))}`), label: "Antigravity", harness: "Antigravity", input: { bot } }];
    },
    async fetch(raw) {
      inputSchema.parse(raw);
      return usageReport(await fetchUsage());
    },
  };
}
