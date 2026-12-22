import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { BOT_LABEL, KEEP_LIVE_LABEL, OPTCHAT_PROVIDER, SEND_BEHAVIOR_LABEL, type Bot } from "../shared/rpc";
import { chatProvider, engineById, engineOfProvider, isOptChatProvider, providerModel, readChatSetting, type ChatRun } from "../shared/engines";

/** The slice of the Paseo SDK this module uses, so tests can pass a fake. */
export interface BotsPaseo {
  projects: {
    list(): Promise<{
      projects: Array<{
        projectRootPath: string;
        projectDisplayName: string;
        projectCustomName?: string | null;
      }>;
    }>;
  };
  agents: {
    list(options?: {
      filter?: { labels?: Record<string, string>; includeArchived?: boolean };
    }): Promise<{ entries: Array<{ agent: AgentLike }> }>;
    ref(id: string): {
      archive(): Promise<unknown>;
      /** Sends a user message (the new bot's intro prompt). */
      send?(text: string, options?: { messageId?: string }): Promise<unknown>;
      /** Paseo fork 0.11.2+ (chat-prefetch); older daemons lack it. Merges labels; does not resume. */
      setLabels?(labels: Record<string, string>): Promise<unknown>;
      /** Paseo fork (MU1)+; older daemons lack them: a change of model then starts a new chat. */
      setModel?(modelId: string | null): Promise<unknown>;
      setThinkingOption?(thinkingOptionId: string | null): Promise<unknown>;
      timeline?: {
        refetch(options?: { direction?: "tail"; limit?: number; projection?: "projected" | "canonical" }): Promise<{
          entries: Array<{ timestamp: string; turnId?: string; item: { type: string; text?: string; message?: string } }>;
          hasOlder: boolean;
        }>;
        /** A row of this plugin's own; throws while the daemon has not loaded the chat. */
        append?(item: { type: "plugin"; id: string; kind: string; version: number; data: { text: string } }): Promise<unknown>;
      };
    };
  };
  workspaces: {
    open(cwd: string): Promise<{
      agents: {
        create(options: {
          config: { provider: string; thinkingOptionId?: string };
          title?: string;
          labels?: Record<string, string>;
        }): Promise<{ id: string }>;
      };
    }>;
  };
  /** The provider's models, to start a chat on an engine saved without one (concreteChat). */
  providers?: {
    listModels(provider: string): Promise<{
      models?: Array<{ id: string; isDefault?: boolean; isSelectable?: boolean }>;
      error?: string | null;
    }>;
  };
  config: { get(): Promise<unknown> };
}

export interface AgentLike {
  id: string;
  cwd?: string | null;
  provider?: string | null;
  /** Configured model, e.g. "anthropic/claude-opus-5-5" (the provider id is separate). */
  model?: string | null;
  thinkingOptionId?: string | null;
  effectiveThinkingOptionId?: string | null;
  runtimeInfo?: { model?: string | null; thinkingOptionId?: string | null } | null;
  labels?: Record<string, string> | null;
  updatedAt?: string | null;
  lastActivityAt?: string | null;
  archivedAt?: string | null;
  /** initializing | idle | running | error | closed */
  status?: string | null;
  requiresAttention?: boolean | null;
  attentionReason?: string | null;
  attentionTimestamp?: string | null;
}

/** A chat's run: the Paseo provider string (shared/engines.ts says which engine it is) and the effort. */
export type ChatConfig = ChatRun;

/** No model named: OptChat (pi) uses the model the user signed in with. */
export const DEFAULT_CHAT_CONFIG: ChatConfig = { provider: OPTCHAT_PROVIDER };

let defaultModel: string | null = null;
let defaultThinking: string | null = null;

/**
 * The host's bot model (setup's "Choose models": `models.bots`, else the older `defaultModel`
 * setting), e.g. "openai-codex/gpt-6-sol", and its effort. null: none (OptChat's own default).
 * No hard-coded model or effort: setup.apply sets them (27 Oct).
 */
export function setDefaultChatModel(model: string | null, thinking: string | null = null): void {
  defaultModel = model;
  defaultThinking = thinking;
}

/** Provider of bots on Claude Code (server/cc/provider.ts), from the engine table. */
export const CC_CHAT_PROVIDER = engineById("claude-code")!.provider;
let claudeCodeReady: () => Promise<boolean> = async () => false;
/**
 * Whether new bot chats with no model chosen run on Claude Code: true when the host's Claude Code is logged in with a
 * plan (server/cc/launch.ts claudePlanReady). A host with a pi model chosen (setup's "Choose models") keeps pi.
 */
export function setClaudeCodeReady(check: () => Promise<boolean>): void {
  claudeCodeReady = check;
}

let ccChatCreated: (bot: Bot, agentId: string) => void = () => {};
/**
 * Called once a Claude Code or Antigravity chat is made (index.server.ts: when the bot's OptChat profile already has a log, the chat
 * is reloaded so it shows that history; a new chat opens with history "skip", so it looked empty until a refresh).
 */
export function setCcChatCreated(hook: (bot: Bot, agentId: string) => void): void {
  ccChatCreated = hook;
}

/** Config for a new bot chat when no "bot" agent profile names a model. */
export function defaultChatConfig(): ChatConfig {
  if (!defaultModel) return DEFAULT_CHAT_CONFIG;
  // A pick from setup names its engine first when it is not pi ("claude-code/<model>", server/cc/setup-models.ts).
  const head = defaultModel.split("/")[0]!;
  const engine = head !== "pi" ? engineById(head) : null;
  const provider = engine ? chatProvider(engine, providerModel(defaultModel)) : chatProvider(engineById("pi")!, defaultModel);
  return { provider, ...(defaultThinking ? { thinkingOptionId: defaultThinking } : {}) };
}

/** Agent profile id whose provider/model/thinking new bot chats use. */
export const BOT_AGENT_PROFILE_ID = "bot";

const PROFILE_FILE = ".optchat-profile";
const META_FILE = ".bot.json";

function titleCase(id: string): string {
  return id
    .split(/[-_]+/)
    .filter(Boolean)
    .map((word) => word[0]!.toUpperCase() + word.slice(1))
    .join(" ");
}

/** Paseo's project names by root path. Throws when the daemon does not answer. */
async function projectNames(paseo: Pick<BotsPaseo, "projects">): Promise<Map<string, string>> {
  const names = new Map<string, string>();
  for (const project of (await paseo.projects.list()).projects) {
    names.set(project.projectRootPath, project.projectCustomName || project.projectDisplayName);
  }
  return names;
}

/** A bot is any folder under `root` that holds an OptChat profile marker. */
export async function discoverBots(root: string, paseo: Pick<BotsPaseo, "projects">): Promise<Bot[]> {
  // Names fall back to the folder; discovery must not fail because the directory is busy.
  return botsInDir(root, await projectNames(paseo).catch(() => new Map<string, string>()));
}

/** The bots under `root`, named from `names` (Paseo project names) where .bot.json gives none. */
export async function botsInDir(root: string, names: ReadonlyMap<string, string>): Promise<Bot[]> {
  let dirs: string[];
  try {
    dirs = (await readdir(root, { withFileTypes: true }))
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name);
  } catch {
    return [];
  }
  const bots: Bot[] = [];
  for (const id of dirs) {
    const cwd = join(root, id);
    try {
      if (!(await readFile(join(cwd, PROFILE_FILE), "utf8")).trim()) continue;
    } catch {
      continue;
    }
    let meta: { name?: unknown; icon?: unknown; order?: unknown; avatar?: unknown; featured?: unknown } = {};
    try {
      meta = JSON.parse(await readFile(join(cwd, META_FILE), "utf8"));
    } catch {
      // optional
    }
    const projectName = names.get(cwd);
    const projectNameIsDerived = projectName === undefined || projectName === id;
    bots.push({
      id,
      cwd,
      name:
        typeof meta.name === "string" && meta.name
          ? meta.name
          : projectNameIsDerived
            ? titleCase(id)
            : projectName,
      icon: typeof meta.icon === "string" && meta.icon ? meta.icon : "Bot",
      order: typeof meta.order === "number" ? meta.order : 100,
      avatar: typeof meta.avatar === "string" && meta.avatar.trim() ? meta.avatar.trim() : null,
      featured: meta.featured === true,
      agentId: null,
    });
  }
  return withFeatured(bots.sort((a, b) => a.order - b.order || a.name.localeCompare(b.name)));
}

/**
 * At most one featured bot: the first that sets "featured", else the one bot with the lowest
 * `order` when no other bot shares that order. `bots` is sorted by order.
 */
export function withFeatured<T extends { order: number; featured: boolean }>(bots: T[]): T[] {
  const explicit = bots.findIndex((bot) => bot.featured);
  const pick =
    explicit >= 0 ? explicit : bots.length > 1 && bots[0]!.order < bots[1]!.order ? 0 : bots.length === 1 ? 0 : -1;
  return bots.map((bot, i) => (bot.featured === (i === pick) ? bot : { ...bot, featured: i === pick }));
}

function recency(agent: AgentLike): string {
  return agent.lastActivityAt ?? agent.updatedAt ?? "";
}

/** An OptChat chat, on any engine of the table (shared/engines.ts). */
const isOptChat = isOptChatProvider;

/** The bot's current chat among `agents`: a labelled chat first, else an OptChat agent started by hand in its folder. */
export function chatFor(bot: Pick<Bot, "id" | "cwd">, agents: AgentLike[]): AgentLike | null {
  const active = agents.filter((agent) => !agent.archivedAt);
  const labelled = active.filter((agent) => agent.labels?.[BOT_LABEL] === bot.id);
  const candidates = labelled.length
    ? labelled
    : active.filter(
        (agent) => !agent.labels?.[BOT_LABEL] && agent.cwd === bot.cwd && isOptChat(agent.provider),
      );
  return [...candidates].sort((a, b) => recency(b).localeCompare(recency(a)))[0] ?? null;
}

/** The bot an agent is a chat of (current or not): its bot= label, else an OptChat agent in the bot's folder. */
export function botOfAgent(agent: AgentLike, bots: Array<Pick<Bot, "id" | "cwd">>): string | null {
  const label = agent.labels?.[BOT_LABEL];
  if (label) return bots.some((bot) => bot.id === label) ? label : null;
  if (!isOptChat(agent.provider)) return null;
  return bots.find((bot) => bot.cwd === agent.cwd)?.id ?? null;
}

async function activeAgents(paseo: Pick<BotsPaseo, "agents">): Promise<AgentLike[]> {
  return (await paseo.agents.list()).entries.map((entry) => entry.agent);
}

/**
 * Daemon lifecycle hooks after which the project or agent list may read differently: a chat made,
 * archived or closed, a turn's start or end (status, activity time, "finished" attention), a
 * permission asked or answered (attention), a workspace (project) added or archived.
 */
export const LIST_CHANGE_EVENTS = [
  "agent.created",
  "agent.closed",
  "agent.archived",
  "agent.turn_started",
  "agent.turn_ended",
  "agent.permission_requested",
  "agent.permission_resolved",
  "workspace.created",
  "workspace.archived",
] as const;

/** How long cached daemon lists are trusted with no change event (the informer's full resync). */
export const LISTS_RESYNC_MS = 30_000;
/**
 * After a change event, reads keep going to the daemon this long: the event may reach the plugin
 * before the daemon's list shows the change (a turn's end before the agent reads idle).
 */
export const LISTS_SETTLE_MS = 2_000;

export interface DaemonListsValue {
  names: ReadonlyMap<string, string>;
  agents: AgentLike[];
}

/**
 * The two daemon lists every bots read needs (`project.list` for names, `fetch_agents` for chats),
 * listed once and then followed (Kubernetes informer pattern): after `watch()`, reads share one
 * cached copy until a change event (`changed()`, from the daemon's lifecycle hooks and the plugin's
 * own writes) or LISTS_RESYNC_MS, whichever comes first. The resync covers changes no hook reports
 * (attention cleared on another device, a renamed project) and any event that was missed.
 * Before `watch()` (a host without lifecycle hooks) every read goes to the daemon, as before.
 * Bot folders are always read fresh: they are local files, not daemon calls.
 */
export class DaemonLists {
  private cached: (DaemonListsValue & { at: number }) | null = null;
  private inflight: { at: number; promise: Promise<DaemonListsValue> } | null = null;
  private changedAt = Number.NEGATIVE_INFINITY;
  private watching = false;

  constructor(
    private readonly options: { resyncMs?: number; settleMs?: number; now?: () => number } = {},
  ) {}

  /** Change events arrive from now on, so cached lists can be trusted between them. */
  watch(): void {
    this.watching = true;
  }

  /** Something the lists show may have changed: the next read after the settle window lists again. */
  changed(): void {
    this.changedAt = this.now();
  }

  async read(paseo: Pick<BotsPaseo, "projects" | "agents">): Promise<DaemonListsValue> {
    if (!this.watching) return this.list(paseo);
    const now = this.now();
    // A copy listed before the last change settled could miss it; so could one older than a resync.
    const validFrom = this.changedAt + (this.options.settleMs ?? LISTS_SETTLE_MS);
    const cached = this.cached;
    if (cached && cached.at >= validFrom && now - cached.at < (this.options.resyncMs ?? LISTS_RESYNC_MS)) return cached;
    if (this.inflight && this.inflight.at >= validFrom) return this.inflight.promise;
    const promise = this.list(paseo).then((value) => {
      // A failed name list is not kept: the next read asks again.
      if (value.complete && (!this.cached || now >= this.cached.at)) this.cached = { ...value, at: now };
      return value;
    });
    const entry = { at: now, promise };
    this.inflight = entry;
    const clear = () => {
      if (this.inflight === entry) this.inflight = null;
    };
    promise.then(clear, clear);
    return promise;
  }

  private async list(paseo: Pick<BotsPaseo, "projects" | "agents">): Promise<DaemonListsValue & { complete: boolean }> {
    const [names, agents] = await Promise.all([projectNames(paseo).catch(() => null), activeAgents(paseo)]);
    // Names fall back to the last good list, then to the folder: a busy daemon must not break discovery.
    return { names: names ?? this.cached?.names ?? new Map(), agents, complete: names !== null };
  }

  private now(): number {
    return (this.options.now ?? Date.now)();
  }
}

/** New chats follow the "bot" agent profile, so model and thinking are edited in Paseo settings. */
export async function chatConfig(paseo: Pick<BotsPaseo, "config">): Promise<ChatConfig> {
  try {
    const config = (await paseo.config.get()) as Record<string, any>;
    const profiles: unknown =
      config?.agentProfiles ?? config?.daemon?.agentProfiles ?? config?.config?.daemon?.agentProfiles;
    if (Array.isArray(profiles)) {
      const profile = profiles.find((p) => p && p.id === BOT_AGENT_PROFILE_ID);
      // A profile without a model (DinoBot's installer writes one) defers to the host's choice.
      if (profile && typeof profile.provider === "string" && profile.model) {
        return {
          provider: profile.model ? `${profile.provider}/${profile.model}` : profile.provider,
          ...(profile.thinkingOptionId ? { thinkingOptionId: profile.thinkingOptionId } : {}),
        };
      }
    }
  } catch {
    // fall through
  }
  return defaultChatConfig();
}

/**
 * The model and thinking an OptChat chat runs on, so a new chat keeps what the owner picked in the
 * app. Null when the chat is not OptChat or reports no model.
 */
export function carriedChatConfig(agent: AgentLike | undefined): ChatConfig | null {
  const engine = agent && isOptChatProvider(agent.provider) ? engineOfProvider(agent.provider) : null;
  if (!agent || !engine) return null;
  const model = agent.runtimeInfo?.model || agent.model;
  if (!model && !engine.bareProvider) return null;
  const thinking = agent.effectiveThinkingOptionId || agent.runtimeInfo?.thinkingOptionId || agent.thinkingOptionId;
  return { provider: chatProvider(engine, model), ...(thinking ? { thinkingOptionId: thinking } : {}) };
}

/**
 * The engine and model picked when the bot was made (`chat` in its .bot.json: `chat.engine`, or the older
 * `chat.provider`), if any.
 */
export async function botChatConfig(cwd: string): Promise<ChatConfig | null> {
  try {
    const meta = JSON.parse(await readFile(join(cwd, META_FILE), "utf8")) as { chat?: unknown };
    return readChatSetting(meta.chat);
  } catch {
    return null;
  }
}

/** The engine a chat config runs on (shared/engines.ts id: `pi`, `claude-code`); "" for none known. */
export const chatEngine = (config: ChatConfig) => engineOfProvider(config.provider)?.id ?? "";

/**
 * The chat config with a model: Paseo starts agents only from "provider/model", while a bot may be set to an engine
 * alone (Claude Code or Antigravity picked with no model, or no model chosen on the host). Such an engine starts on its
 * provider's default model, the one the model picker shows for it.
 */
export async function concreteChat(config: ChatConfig, paseo: Pick<BotsPaseo, "providers">): Promise<ChatConfig> {
  // No model list (an SDK without providers): Paseo decides.
  if (providerModel(config.provider) || !paseo.providers) return config;
  const list = await paseo.providers.listModels(config.provider);
  const models = (list?.models ?? []).filter((m) => m.isSelectable !== false);
  const model = models.find((m) => m.isDefault) ?? models[0];
  if (!model) throw new Error(`No model to start a chat on ${config.provider}${list?.error ? `: ${list.error}` : ""}.`);
  return { ...config, provider: `${config.provider}/${model.id}` };
}

export async function createChat(bot: Bot, paseo: BotsPaseo, carried?: ChatConfig | null): Promise<string> {
  const workspace = await paseo.workspaces.open(bot.cwd);
  const configured = (await botChatConfig(bot.cwd)) ?? (await chatConfig(paseo));
  // A chat's own pick carries over only on the engine the bot is set to: after a switch in Bot models (.bot.json
  // `chat`, or the host's bot model) the new chat runs on the new engine, not the old chat's.
  let config = carried && (configured === DEFAULT_CHAT_CONFIG || chatEngine(carried) === chatEngine(configured)) ? carried : configured;
  // No model chosen anywhere (a fresh host that logged in to Claude Code only): the bot runs on Claude Code.
  if (config === DEFAULT_CHAT_CONFIG && (await claudeCodeReady().catch(() => false))) config = { provider: CC_CHAT_PROVIDER };
  config = await concreteChat(config, paseo);
  const agent = await workspace.agents.create({
    config,
    title: bot.name,
    labels: { [BOT_LABEL]: bot.id, [SEND_BEHAVIOR_LABEL]: "queue", [KEEP_LIVE_LABEL]: "1" },
  });
  // Both engines that keep OptChat memory in the plugin (Claude Code, Antigravity) open a new chat without history.
  if (chatEngine(config) === "claude-code" || chatEngine(config) === "antigravity")
    try {
      ccChatCreated(bot, agent.id);
    } catch {}
  return agent.id;
}

/**
 * Label changes that make each bot's current chat the only keep-live chat of that bot: "1" on the
 * current chat, "0" on any other chat of the bot that still says "1". Agents the plugin does not
 * own are left alone.
 */
export function keepLiveChanges(
  bots: Array<Pick<Bot, "id" | "cwd">>,
  agents: AgentLike[],
): Array<{ agentId: string; value: "1" | "0" }> {
  const current = new Set(
    bots.map((bot) => chatFor(bot, agents)?.id).filter((id): id is string => id !== undefined),
  );
  const changes: Array<{ agentId: string; value: "1" | "0" }> = [];
  for (const agent of agents) {
    if (agent.archivedAt || !botOfAgent(agent, bots)) continue;
    const label = agent.labels?.[KEEP_LIVE_LABEL];
    if (current.has(agent.id)) {
      if (label !== "1") changes.push({ agentId: agent.id, value: "1" });
    } else if (label === "1") {
      changes.push({ agentId: agent.id, value: "0" });
    }
  }
  return changes;
}

/** Serialises work per bot so a double tap cannot create two chats. */
export class BotLocks {
  private readonly tails = new Map<string, Promise<unknown>>();
  run<T>(botId: string, work: () => Promise<T>): Promise<T> {
    const previous = this.tails.get(botId) ?? Promise.resolve();
    const next = previous.catch(() => undefined).then(work);
    // The tail only orders work; the caller handles `next`'s failure, so the tail must never reject.
    const tail: Promise<unknown> = next
      .catch(() => undefined)
      .finally(() => {
        if (this.tails.get(botId) === tail) this.tails.delete(botId);
      });
    this.tails.set(botId, tail);
    return next;
  }
}

export class BotsService {
  private readonly locks = new BotLocks();
  constructor(
    private readonly root: string,
    /** Shared daemon lists for the read paths; writes (open, new chat, archive) still read fresh. */
    readonly lists: DaemonLists = new DaemonLists(),
  ) {}

  /** Bots (folders read now) and agents (the shared daemon lists). */
  private async read(paseo: BotsPaseo): Promise<{ bots: Bot[]; agents: AgentLike[] }> {
    const { names, agents } = await this.lists.read(paseo);
    return { bots: await botsInDir(this.root, names), agents };
  }

  /**
   * Applies keepLiveChanges. Runs at start (backfill), after open/newChat and from the home poll,
   * so chats started by hand pick up the label too. Returns how many labels were written.
   */
  async syncKeepLive(paseo: BotsPaseo): Promise<number> {
    const { bots, agents } = await this.read(paseo);
    let written = 0;
    for (const { agentId, value } of keepLiveChanges(bots, agents)) {
      const ref = paseo.agents.ref(agentId);
      if (!ref.setLabels) return written;
      await ref.setLabels({ [KEEP_LIVE_LABEL]: value });
      written += 1;
      this.lists.changed();
    }
    return written;
  }

  /** Bots with their current chat, from one directory read. */
  async list(paseo: BotsPaseo): Promise<Bot[]> {
    return (await this.listWithOwners(paseo)).bots;
  }

  /** Bots with their current chat, plus a map from any live agent id to the bot it is a chat of. */
  async listWithOwners(paseo: BotsPaseo): Promise<{ bots: Bot[]; ownerOf: (agentId: string) => string | null }> {
    const { bots, agents } = await this.read(paseo);
    const owners = new Map<string, string>();
    for (const agent of agents) {
      const owner = botOfAgent(agent, bots);
      if (owner) owners.set(agent.id, owner);
    }
    return {
      bots: bots.map((bot) => ({ ...bot, agentId: chatFor(bot, agents)?.id ?? null })),
      ownerOf: (agentId) => owners.get(agentId) ?? null,
    };
  }

  /** Bots with their current chat, the chats themselves and the owner map, from one read of each. */
  async snapshot(paseo: BotsPaseo): Promise<{ bots: Bot[]; chats: Map<string, AgentLike>; ownerOf: (agentId: string) => string | null }> {
    const { bots, agents } = await this.read(paseo);
    const owners = new Map<string, string>();
    for (const agent of agents) {
      const owner = botOfAgent(agent, bots);
      if (owner) owners.set(agent.id, owner);
    }
    const chats = new Map<string, AgentLike>();
    const withChats = bots.map((bot) => {
      const chat = chatFor(bot, agents);
      if (chat) chats.set(chat.id, chat);
      return { ...bot, agentId: chat?.id ?? null };
    });
    return { bots: withChats, chats, ownerOf: (agentId) => owners.get(agentId) ?? null };
  }

  /** Each bot's current chat, as Paseo lists it (status and attention fields included). */
  async chats(paseo: BotsPaseo): Promise<AgentLike[]> {
    const { bots, agents } = await this.read(paseo);
    return bots.map((bot) => chatFor(bot, agents)).filter((agent): agent is AgentLike => agent !== null);
  }

  /** Each bot with its current chat (null when it has none), from one directory read. */
  async botChats(paseo: BotsPaseo): Promise<Array<{ bot: Bot; chat: AgentLike | null }>> {
    const { bots, agents } = await this.read(paseo);
    return bots.map((bot) => {
      const chat = chatFor(bot, agents);
      return { bot: { ...bot, agentId: chat?.id ?? null }, chat };
    });
  }

  private async bot(botId: string, paseo: BotsPaseo): Promise<Bot> {
    const bot = (await discoverBots(this.root, paseo)).find((candidate) => candidate.id === botId);
    if (!bot) throw new Error(`Unknown bot: ${botId}. Add ${join(this.root, botId, PROFILE_FILE)}.`);
    return bot;
  }

  open(botId: string, paseo: BotsPaseo) {
    return this.locks.run(botId, async () => {
      const bot = await this.bot(botId, paseo);
      const existing = chatFor(bot, await activeAgents(paseo));
      if (existing) return { agentId: existing.id, created: false };
      const agentId = await createChat(bot, paseo);
      this.lists.changed();
      return { agentId, created: true };
    });
  }

  /**
   * A just-created bot: open its first chat now and send the intro prompt, so it says hello before
   * the user opens it. Older daemons without `send` just get the chat.
   */
  introduce(botId: string, paseo: BotsPaseo, prompt: string) {
    return this.open(botId, paseo).then(async (result) => {
      const ref = paseo.agents.ref(result.agentId);
      if (ref.send) await ref.send(prompt);
      return result;
    });
  }

  /** Archives every open chat of the bot (before Delete bot moves its folder away). */
  archiveChats(botId: string, paseo: BotsPaseo) {
    return this.locks.run(botId, async () => {
      const bot = await this.bot(botId, paseo);
      const open = (await activeAgents(paseo)).filter(
        (agent) => !agent.archivedAt && (agent.labels?.[BOT_LABEL] === bot.id || (!agent.labels?.[BOT_LABEL] && agent.cwd === bot.cwd)),
      );
      for (const chat of open) await paseo.agents.ref(chat.id).archive();
      this.lists.changed();
      return open.length;
    });
  }

  /**
   * Switches the bot's current chat to `run` in place when it already runs on that engine: the model and thinking
   * change in the open chat, as the app's model menu always did. Null when there is no such chat or the daemon cannot
   * (no setModel): the caller starts a new chat instead.
   */
  applyInPlace(botId: string, paseo: BotsPaseo, run: ChatConfig) {
    return this.locks.run(botId, async () => {
      const bot = await this.bot(botId, paseo);
      const chat = chatFor(bot, await activeAgents(paseo));
      if (!chat || chatEngine(run) !== (engineOfProvider(chat.provider)?.id ?? "")) return null;
      const ref = paseo.agents.ref(chat.id);
      if (!ref.setModel || !ref.setThinkingOption) return null;
      const model = providerModel(run.provider);
      if ((chat.runtimeInfo?.model || chat.model || "") !== model) await ref.setModel(model || null);
      await ref.setThinkingOption(run.thinkingOptionId ?? null);
      this.lists.changed();
      return { agentId: chat.id };
    });
  }

  /**
   * Archives the bot's open chats (memory lives in the OptChat profile, not the chat) and starts a fresh one. `carry`
   * false: the new chat runs on the bot's setting, not the old chat's pick (after Edit bot changed the setting).
   */
  newChat(botId: string, paseo: BotsPaseo, opts: { carry?: boolean } = {}) {
    return this.locks.run(botId, async () => {
      const bot = await this.bot(botId, paseo);
      const agents = await activeAgents(paseo);
      const open = agents.filter(
        (agent) =>
          !agent.archivedAt &&
          (agent.labels?.[BOT_LABEL] === bot.id ||
            (!agent.labels?.[BOT_LABEL] && agent.cwd === bot.cwd && isOptChat(agent.provider))),
      );
      // The new chat keeps the model and thinking of the chat it replaces (a switch made in the app).
      const carried = opts.carry === false ? null : carriedChatConfig(chatFor(bot, agents) ?? undefined);
      try {
        for (const chat of open) await paseo.agents.ref(chat.id).archive();
        return { agentId: await createChat(bot, paseo, carried), archived: open.length };
      } finally {
        this.lists.changed();
      }
    });
  }
}
