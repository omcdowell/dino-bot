/** The Edit sheet's compaction model: OptChat's `{ provider, model, thinking }` <-> Paseo model ids. */
import { COMPACTOR_THINKING, type Compactor, type CompactorRunnerSetting, type SummariesInfo } from "./manage-rpc";
import { CLAUDE_SUMMARIES, type EngineSummaries } from "./engines";
import { isClaudeCompactor, parseRunner, resolveRunner, type CompactorRunner } from "./compactor-runner";

/**
 * The Claude compactor a bot gets when nobody chose one: the newest Sonnet (pi-optchat's src/newest-sonnet.ts
 * NEWEST_SONNET, written out as this is client code too; test/newest-sonnet.test.ts checks they are the same).
 */
export const SONNET_COMPACTOR = { provider: "anthropic", model: "claude-sonnet", thinking: "medium" } as const;

/** Paseo's optchat catalogue names a model `<pi provider>/<pi model id>`. */
export function compactorModelId(choice: { provider: string; model: string }): string {
  return `${choice.provider}/${choice.model}`;
}

/** Back from the picker; an unknown thinking level falls back to medium (OptChat's default). */
export function compactorFromModelId(modelId: string, thinking: string | null): Compactor | null {
  const slash = modelId.indexOf("/");
  if (slash <= 0 || slash === modelId.length - 1) return null;
  const level = COMPACTOR_THINKING.find((value) => value === thinking) ?? "medium";
  return { provider: modelId.slice(0, slash), model: modelId.slice(slash + 1), thinking: level };
}

/** A compactor as bots.compactor sent it: with the exact id "the newest Sonnet" means now. */
export type ShownCompactor = Compactor & { resolvedModel?: string };

const isNewest = (choice: Pick<Compactor, "provider" | "model">) => choice.provider === SONNET_COMPACTOR.provider && choice.model === SONNET_COMPACTOR.model;

/** "5.6" of `claude-sonnet-5-6`; null for anything else. */
export function sonnetNumber(id: string | undefined): string | null {
  return /^claude-sonnet-(\d+(?:-\d{1,2})?)(?:-\d{8})?$/.exec(id ?? "")?.[1]?.replace("-", ".") ?? null;
}

/** "Sonnet (latest), now 5.6" (English: the app's setup screen has its own words for it). */
export function latestSonnetName(id: string | undefined): string {
  const version = sonnetNumber(id);
  return version ? `Sonnet (latest), now ${version}` : "Sonnet (latest)";
}

/** The model as the sheet names it. */
export function compactorName(choice: ShownCompactor): string {
  return isNewest(choice) ? latestSonnetName(choice.resolvedModel) : choice.model;
}

/** The model the picker shows as picked: the exact one (its list has no "latest"), so its effort levels are known. */
export function pickerCompactor(choice: ShownCompactor): string {
  return compactorModelId({ ...choice, model: (isNewest(choice) && choice.resolvedModel) || choice.model });
}

/** After the picker: another effort alone keeps "the newest Sonnet"; a model picked in the list is that exact one. */
export function compactorAfterPick(value: ShownCompactor, modelId: string, thinking: string | null): ShownCompactor | null {
  const next = compactorFromModelId(modelId, thinking);
  if (!next || modelId !== pickerCompactor(value) || next.thinking === value.thinking) return next;
  return { ...value, thinking: next.thinking };
}

export function compactorLabel(choice: ShownCompactor): string {
  return isNewest(choice) ? `${compactorName(choice)} · ${choice.thinking}` : `${compactorModelId(choice)} · ${choice.thinking}`;
}

/** The bot's engine as the sheet needs it for the summaries (bots.compactor `summaries`). */
export type SummariesEngine = Pick<SummariesInfo, "label" | "how" | "choices" | "model" | "claude" | "claudeThen" | "noClaude">;

/** Whether the engine summarises on its own completion (it offers "engine"). */
export function ownEngine(engine: Pick<SummariesInfo, "choices"> | null | undefined): boolean {
  return !!engine?.choices.includes("engine");
}

/** Where summaries would run with these choices (shared/compactor-runner.ts: the host's own rules). */
export function runnerPreview(
  setting: CompactorRunnerSetting,
  choice: Compactor,
  hostRunner: CompactorRunner | null,
  engine?: Pick<SummariesInfo, "choices"> | null,
  /** The bot's profile names its own compactor (bots.compactor `compactorChosen`). */
  compactorChosen = false,
): CompactorRunner {
  return resolveRunner({ bot: parseRunner(setting), compactor: choice, host: hostRunner, ownEngine: ownEngine(engine), compactorChosen }).runner;
}

/**
 * One line for a bot whose engine writes its own summaries (pi): on Claude Code for a Claude compaction model when the
 * host has it (`claudeCode`), else in the chat. Null: nothing special about this model (shared/engine-menu.ts summariesLine).
 */
export function selfClaudeNote(summaries: EngineSummaries, choice: ShownCompactor | null, claudeCode: boolean): string | null {
  if (!choice || !claudeCode || !summaries.claude || !isClaudeCompactor(choice)) return null;
  const then = summaries.claudeThen ? ` If that fails, they run on ${summaries.claudeThen}, then on the chat's own provider.` : "";
  return `Summaries run on ${compactorName(choice)} · ${choice.thinking} (${summaries.claude}).${then}`;
}

/** A runner chip's label: the engine's own name for its own runner ("Claude Code", "Antigravity"). */
export function runnerLabel(id: CompactorRunnerSetting, engine: Pick<SummariesInfo, "label">): string {
  if (id === "auto") return "Automatic";
  if (id === "pi") return "pi";
  return engine.label;
}

/** Where an engine's own summaries run, in words: "Antigravity (agy -p, your Google plan) on gemini-4-hydrogen · low". */
export function engineSummaryLine(engine: Pick<SummariesInfo, "label" | "how" | "model">): string {
  const how = engine.how ? ` (${engine.how})` : "";
  const model = engine.model ? `on ${engine.model}` : `on the chat's model (${engine.label}'s default)`;
  return `${engine.label}${how} ${model}`;
}

/**
 * One line under the runner choice: what it means for this model on this engine. The engine's own words come from the
 * engine table (`how`: "the bot's Claude Code session", "agy -p, your Google plan"); none here are per engine.
 */
export function runnerNote(
  setting: CompactorRunnerSetting,
  choice: ShownCompactor,
  effective: CompactorRunner,
  engine: SummariesEngine,
  /** The bot's profile names its own compactor (bots.compactor `compactorChosen`). */
  chosen = false,
): string {
  const auto = setting === "auto" ? " (Automatic)" : "";
  // CR1: pi is not used for Claude models; they run the bot's own way.
  const noPi = setting === "pi" && isClaudeCompactor(choice) ? " pi is not used for Claude models." : "";
  if (ownEngine(engine)) {
    if (effective === "engine" && isClaudeCompactor(choice) && (setting === "pi" || (setting === "auto" && chosen)))
      return engine.noClaude
        ? `Claude Code is not on this computer, so summaries run on ${engineSummaryLine(engine)}.${noPi}`
        : `Summaries run on ${compactorName(choice)} · ${choice.thinking} (${engine.claude ?? CLAUDE_SUMMARIES}). If that fails, they run on ${engine.claudeThen ? `Claude through ${engine.claudeThen}, then on ` : ""}${engineSummaryLine(engine)}.${noPi}`;
    if (effective === "pi") return `Summaries run on this computer's pi sign-in with the compaction model below. If pi fails, they run on ${engine.label}.`;
    return `Summaries run on ${engineSummaryLine(engine)}${auto}.`;
  }
  const how = engine.how ?? `the bot's ${engine.label} session`;
  if (effective === "pi") return `Summaries run on this computer's pi sign-in. If pi fails, they run in ${how}.`;
  // The in-session runner answers on a Claude family alias (FF1): another model would silently become Haiku.
  if (!isClaudeCompactor(choice)) return `${engine.label} can only run Claude models: this runs as Claude Haiku. Choose pi or Automatic to use this model.`;
  return `Summaries run in ${how}${auto}.${noPi}`;
}
