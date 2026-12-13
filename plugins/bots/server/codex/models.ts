/**
 * Codex's live model catalog from `codex app-server` (`model/list`), mapped to Paseo's ProviderModel shape.
 * Supports all Codex reasoning efforts including `ultra` and `persistent` (Codex 0.177+ / GPT-6.3 Astra).
 */
import type { ProviderModel } from "@getpaseo/plugin/server/provider";
import type { Env } from "./cli";
import { connectCodexRpc, type CodexRpcClient, type CodexRpcOptions } from "./rpc";

export interface CodexEffortOption {
  id: string;
  label: string;
  description?: string;
}

export interface CodexModel {
  id: string;
  label: string;
  description: string;
  isDefault: boolean;
  defaultEffort: string | null;
  efforts: CodexEffortOption[];
}

const EFFORT_LABELS: Record<string, string> = {
  none: "None",
  minimal: "Minimal",
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "Extra high",
  max: "Max",
  ultra: "Ultra",
  persistent: "Persistent",
};

const EFFORT_ORDER = ["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra", "persistent"];

export function effortLabel(id: string): string {
  const key = id.trim().toLowerCase();
  return EFFORT_LABELS[key] ?? `${key.charAt(0).toUpperCase()}${key.slice(1)}`;
}

interface WireEffort {
  reasoningEffort?: unknown;
  description?: unknown;
}

interface WireModel {
  id?: unknown;
  model?: unknown;
  displayName?: unknown;
  description?: unknown;
  hidden?: unknown;
  isDefault?: unknown;
  defaultReasoningEffort?: unknown;
  supportedReasoningEfforts?: unknown;
}

/** Parses one `model/list` response page into CodexModels, skipping hidden models. */
export function parseCodexModels(items: readonly unknown[]): CodexModel[] {
  const out: CodexModel[] = [];
  for (const raw of items) {
    if (!raw || typeof raw !== "object") continue;
    const m = raw as WireModel;
    if (m.hidden === true) continue;
    const id = typeof m.model === "string" && m.model.trim() ? m.model.trim() : typeof m.id === "string" ? m.id.trim() : "";
    if (!id) continue;
    const label = typeof m.displayName === "string" && m.displayName.trim() ? m.displayName.trim() : id;
    const description = typeof m.description === "string" ? m.description.trim() : "";
    const rawEfforts = Array.isArray(m.supportedReasoningEfforts) ? (m.supportedReasoningEfforts as WireEffort[]) : [];
    const seen = new Set<string>();
    const efforts: CodexEffortOption[] = [];
    for (const e of rawEfforts) {
      if (!e || typeof e !== "object" || typeof e.reasoningEffort !== "string") continue;
      const eid = e.reasoningEffort.trim();
      if (!eid || seen.has(eid)) continue;
      seen.add(eid);
      const desc = typeof e.description === "string" && e.description.trim() ? e.description.trim() : undefined;
      efforts.push({ id: eid, label: effortLabel(eid), ...(desc ? { description: desc } : {}) });
    }
    efforts.sort((a, b) => {
      const ia = EFFORT_ORDER.indexOf(a.id);
      const ib = EFFORT_ORDER.indexOf(b.id);
      return (ia < 0 ? 999 : ia) - (ib < 0 ? 999 : ib);
    });
    const def = typeof m.defaultReasoningEffort === "string" && m.defaultReasoningEffort.trim() ? m.defaultReasoningEffort.trim() : null;
    out.push({
      id,
      label,
      description,
      isDefault: m.isDefault === true,
      defaultEffort: def && efforts.some((e) => e.id === def) ? def : (efforts[0]?.id ?? null),
      efforts,
    });
  }
  return out;
}

/** Reads all visible models from a live Codex RPC client (following `nextCursor` pagination). */
export async function listCodexModelsRpc(rpc: CodexRpcClient): Promise<CodexModel[]> {
  const collected: unknown[] = [];
  let cursor: string | null = null;
  for (let page = 0; page < 10; page++) {
    const res: { data?: unknown[]; nextCursor?: string | null } = await rpc.request<{
      data?: unknown[];
      nextCursor?: string | null;
    }>("model/list", { includeHidden: false, ...(cursor ? { cursor } : {}) }, 20_000);
    if (Array.isArray(res?.data)) collected.push(...res.data);
    if (!res?.nextCursor) break;
    cursor = res.nextCursor;
  }
  return parseCodexModels(collected);
}

/** Queries Codex's model list via a short-lived `codex app-server --stdio` connection (no turn, no quota). */
export async function codexModels(env: Env = process.env, rpcOptions?: CodexRpcOptions): Promise<CodexModel[]> {
  const rpc = await connectCodexRpc({ env, ...rpcOptions });
  try {
    const models = await listCodexModelsRpc(rpc);
    if (!models.length) throw new Error("codex model/list returned no models");
    return models;
  } finally {
    await rpc.close();
  }
}

/** Codex's models formatted for the app's model + thinking pickers. */
export function pickerModels(list: readonly CodexModel[], current?: string): ProviderModel[] {
  const out: ProviderModel[] = list.map((m) => ({
    id: m.id,
    label: m.label,
    ...(m.description ? { description: m.description } : {}),
    ...(m.isDefault ? { isDefault: true } : {}),
    ...(m.efforts.length
      ? {
          thinkingOptions: m.efforts.map((e) => ({
            id: e.id,
            label: e.label,
            ...(e.description ? { description: e.description } : {}),
          })),
          defaultThinkingOptionId: m.defaultEffort ?? m.efforts[0]!.id,
        }
      : {}),
  }));
  if (current && !out.some((m) => m.id === current)) {
    out.push({ id: current, label: current, description: "Not in Codex's model list now" });
  }
  return out;
}
