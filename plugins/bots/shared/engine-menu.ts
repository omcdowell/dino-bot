/**
 * The one engine / model / thinking menu of a bot (MU1). The New and Edit bot sheets and the chat's own model menu in
 * the composer show the same thing, built from this descriptor, which is built from the engine table
 * (shared/engines.ts): the engines a bot's chat can run on, the provider whose model list each one offers (the
 * models themselves come live from the host's provider snapshot: the pi catalogue, Claude Code's models, `agy models`),
 * and who writes the bot's memory summaries on it.
 *
 * A pick is saved as the bot's .bot.json `chat` (bots.set-chat). The same engine with another model or thinking level
 * applies to the open chat at once; another engine starts a new chat on it (memory carries over).
 */
import type { CompactorRunner } from "./compactor-runner";
import { BOT_LABEL } from "./rpc";
import { summaryRunners } from "./compactor-runner";
import { ENGINES, chatProvider, engineById, engineOfProvider, providerModel, type ChatRun, type EngineEntry, type EngineSummaries } from "./engines";

export interface EngineMenuEntry {
  /** The `chat.engine` setting. */
  id: string;
  label: string;
  /** The Paseo provider whose models the menu lists. */
  provider: string;
  /** Whether the chat must name a model (pi); otherwise no model is the engine's own default. */
  needsModel: boolean;
  /** Who writes the bot's memory summaries, and how to say it. */
  summaries: EngineSummaries;
  /** The runner choices for the summaries ("auto" first); null: none (the engine writes them itself). */
  runners: Array<"auto" | CompactorRunner> | null;
}

function menuEntry(engine: EngineEntry): EngineMenuEntry {
  return {
    id: engine.id,
    label: engine.label,
    provider: engine.provider,
    needsModel: !engine.bareProvider,
    summaries: engine.summaries,
    runners: summaryRunners(engine),
  };
}

export const ENGINE_MENU: readonly EngineMenuEntry[] = ENGINES.map(menuEntry);

/** The menu entry for an engine id or any provider string it runs (`optchat-cc/opus`). */
export function menuEngine(idOrProvider: string | null | undefined): EngineMenuEntry | null {
  const engine = engineById(idOrProvider) ?? engineOfProvider(idOrProvider);
  return engine ? (ENGINE_MENU.find((e) => e.id === engine.id) ?? null) : null;
}

/** The providers the chat's model menu takes over in the composer (a bot's chat runs on one of them). */
export const MENU_PROVIDERS: readonly string[] = ENGINE_MENU.map((e) => e.provider);

export interface MenuModel {
  modelId: string;
  thinkingId: string | null;
}

/** What the menu shows and edits: an engine (by its provider) and the model + thinking picked on it. */
export interface MenuPick {
  provider: string;
  model: MenuModel | null;
}

/** A saved chat as the menu's pick; null when it names no known engine. */
export function pickOfChat(chat: ChatRun | null | undefined): MenuPick | null {
  const engine = chat ? engineOfProvider(chat.provider) : null;
  if (!chat || !engine) return null;
  return { provider: engine.provider, model: { modelId: providerModel(chat.provider), thinkingId: chat.thinkingOptionId ?? null } };
}

/**
 * The pick as a chat run; undefined when it cannot run yet (pi with no model). An engine with its own default runs with
 * no model.
 */
export function chatOfPick(pick: MenuPick): ChatRun | undefined {
  const engine = engineOfProvider(pick.provider);
  if (!engine) return undefined;
  const modelId = pick.model?.modelId ?? "";
  if (!modelId && !engine.bareProvider) return undefined;
  const thinking = pick.model?.thinkingId;
  return { provider: chatProvider(engine, modelId || null), ...(modelId && thinking ? { thinkingOptionId: thinking } : {}) };
}

/** Whether the pick differs from the saved chat (and can run). */
export function pickChanged(saved: ChatRun | null | undefined, pick: MenuPick): boolean {
  const next = chatOfPick(pick);
  if (!next) return false;
  return !saved || saved.provider !== next.provider || (saved.thinkingOptionId ?? "") !== (next.thinkingOptionId ?? "");
}

/** Whether going from `saved` to `next` changes engine, which starts a new chat; the same engine applies in place. */
export function engineChanges(saved: ChatRun | null | undefined, next: ChatRun): boolean {
  return engineOfProvider(saved?.provider)?.id !== engineOfProvider(next.provider)?.id;
}

/** The menu's note under the engine chips when the pick would change engine. */
export const NEW_CHAT_NOTE = "Starts a new chat on this engine. Memory carries over.";

/**
 * A model id as a short name, for the composer chip on apps without the app's own chip (ComposerModelChip): the last
 * path segment, spelled out, without the "Claude" the engine already says ("claude-opus-5-5" -> "Opus 5.5",
 * "openai-codex/gpt-6.1-luna" -> "GPT 6.1 Luna"). Newer apps name it from their catalogue instead.
 */
export function shortModelName(modelId: string): string {
  const last = modelId.trim().slice(modelId.trim().lastIndexOf("/") + 1);
  const words: string[] = [];
  for (const word of last.split(/[-_\s]+/).filter(Boolean)) {
    const prev = words[words.length - 1];
    if (/^\d+$/.test(word) && prev && /^\d+$/.test(prev)) words[words.length - 1] = `${prev}.${word}`;
    else words.push(/^(gpt|glm)$/i.test(word) ? word.toUpperCase() : word[0]!.toUpperCase() + word.slice(1));
  }
  if (words.length > 1 && /^claude$/i.test(words[0]!)) words.shift();
  return words.join(" ");
}

/**
 * The composer chip's words on apps without ComposerModelChip: the model and thinking level only, short ("Opus 5.5 ·
 * medium"); the engine is the glyph's, never a long run of text beside the ring and mic (CO3).
 */
export function chipLabel(pick: MenuPick, modelLabel?: string | null): string {
  const model = modelLabel || (pick.model?.modelId ? shortModelName(pick.model.modelId) : "Default");
  return pick.model?.thinkingId ? `${model} · ${pick.model.thinkingId}` : model;
}

/**
 * Where the summaries run on an engine, as one line for the sheet (no runner chosen yet, or none to choose): "Summaries
 * run in pi-optchat's own compactor, inside the chat." The runner choice itself has its own notes (shared/compactor.ts).
 */
export function summariesLine(engine: EngineMenuEntry): string {
  const s = engine.summaries;
  if (s.runner === "self") return `Summaries run in ${s.how}, on the compaction model below.`;
  if (s.runner === "engine") return `Summaries run on ${engine.label} (${s.how}) on ${s.model ? `${s.model.id} · ${s.model.level}` : "the chat's model"}.`;
  return `Summaries run in ${s.how}.`;
}

/**
 * The summaries section's facts for a bot on this engine (bots.compactor `summaries`): its runner choices, how its
 * default runner runs, and the model its own engine summarises on (the engine table's summary model, else the chat's).
 * Null for an engine with no choice (pi).
 * The host sends it; an app talking to a host from before AS1 builds it from its own table.
 */
export function summariesInfo(
  engine: EngineMenuEntry,
  chat: ChatRun | null,
  /** Whether the host has Claude Code (bots.compactor `claudeCode`); undefined: not known, taken as yes. */
  claudeCode?: boolean,
): { engine: string; label: string; how: string; choices: Array<"auto" | CompactorRunner>; model: string | null; claude?: string; claudeThen?: string; noClaude?: boolean } | null {
  if (!engine.runners) return null;
  const own = engine.summaries.runner === "engine";
  const fixed = own ? engine.summaries.model : undefined;
  const model = fixed ? "" : own && chat ? providerModel(chat.provider) : "";
  return {
    engine: engine.id,
    label: engine.label,
    how: engine.summaries.how,
    choices: engine.runners,
    model: fixed ? `${fixed.id} · ${fixed.level}` : model ? `${model}${chat?.thinkingOptionId ? ` · ${chat.thinkingOptionId}` : ""}` : null,
    ...(own ? claudeWays(engine, claudeCode !== false) : {}),
  };
}

/** How a Claude compactor runs on an engine with its own completion: Claude Code, then the engine's own Claude; `noClaude`: neither is here. */
function claudeWays({ summaries: s }: EngineMenuEntry, claudeCode: boolean): { claude?: string; claudeThen?: string; noClaude?: boolean } {
  if (claudeCode) return { ...(s.claude ? { claude: s.claude } : {}), ...(s.claudeThen ? { claudeThen: s.claudeThen } : {}) };
  return s.claudeThen ? { claude: s.claudeThen } : { noClaude: true };
}

/**
 * What the line under the menu says. `new`: a new bot's pick; `edit` (Edit bot) and `chat` (the composer's menu):
 * against the saved or running chat. Null: nothing.
 */
export function menuNote(mode: "new" | "edit" | "chat", saved: ChatRun | null | undefined, pick: MenuPick): string | null {
  const next = chatOfPick(pick);
  if (mode === "new") return next ? "Change it later from the chat's model menu." : "Not chosen: your default bot model.";
  if (!next || !pickChanged(saved, pick)) {
    if (mode === "chat") return null;
    return saved ? "What this bot's chats run on." : "Not chosen: your default bot model.";
  }
  if (engineChanges(saved, next)) return NEW_CHAT_NOTE;
  return mode === "chat" ? "Applies to this chat now." : "Saving switches the open chat to this model.";
}

/** The composer agent the chat's model menu is offered for (Paseo `addAgentModelMenu`). */
export interface MenuAgent {
  provider: string;
  model: string | null;
  thinkingOptionId: string | null;
  labels: Record<string, string>;
}

/** A bot's main chat: labelled with its bot and on one of the bot engines. Other agents keep the app's own menu. */
export function isBotChat(agent: Pick<MenuAgent, "provider" | "labels">): boolean {
  return !!agent.labels[BOT_LABEL] && MENU_PROVIDERS.includes(agent.provider.split("/")[0]!);
}

/** The running chat as a run (to compare against) and as the menu's pick; null on an engine the menu does not know. */
export function liveChat(agent: Pick<MenuAgent, "provider" | "model" | "thinkingOptionId">): { run: ChatRun; pick: MenuPick } | null {
  const engine = engineOfProvider(agent.provider);
  if (!engine) return null;
  const run: ChatRun = { provider: chatProvider(engine, agent.model), ...(agent.thinkingOptionId ? { thinkingOptionId: agent.thinkingOptionId } : {}) };
  return { run, pick: { provider: engine.provider, model: agent.model ? { modelId: agent.model, thinkingId: agent.thinkingOptionId } : null } };
}
