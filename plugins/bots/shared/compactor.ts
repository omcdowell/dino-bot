/** The Edit sheet's compaction model: OptChat's `{ provider, model, thinking }` <-> Paseo model ids. */
import { COMPACTOR_THINKING, type Compactor, type CompactorRunnerSetting, type SummariesInfo } from "./manage-rpc";
import { isClaudeCompactor, parseRunner, resolveRunner, type CompactorRunner } from "./compactor-runner";

/**
 * The Claude compactor a bot gets when nobody chose one (as pi-optchat's src/profiles.ts and model-defaults.ts).
 * test/pi-models.test.mjs checks that the shipped pi knows it.
 */
export const SONNET_COMPACTOR = { provider: "anthropic", model: "claude-sonnet-5-6", thinking: "medium" } as const;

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

export function compactorLabel(choice: Compactor): string {
  return `${compactorModelId(choice)} · ${choice.thinking}`;
}

/** The bot's engine as the sheet needs it for the summaries (bots.compactor `summaries`). */
export type SummariesEngine = Pick<SummariesInfo, "label" | "how" | "choices" | "model" | "claude">;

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
  choice: Compactor,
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
      return `Summaries run on ${choice.model} · ${choice.thinking} (${engine.claude ?? `Claude Code, your Claude sign-in`}). If that fails, they run on ${engineSummaryLine(engine)}.${noPi}`;
    if (effective === "pi") return `Summaries run on this computer's pi sign-in with the compaction model below. If pi fails, they run on ${engine.label}.`;
    return `Summaries run on ${engineSummaryLine(engine)}${auto}.`;
  }
  const how = engine.how ?? `the bot's ${engine.label} session`;
  if (effective === "pi") return `Summaries run on this computer's pi sign-in. If pi fails, they run in ${how}.`;
  // The in-session runner answers on a Claude family alias (FF1): another model would silently become Haiku.
  if (!isClaudeCompactor(choice)) return `${engine.label} can only run Claude models: this runs as Claude Haiku. Choose pi or Automatic to use this model.`;
  return `Summaries run in ${how}${auto}.${noPi}`;
}
