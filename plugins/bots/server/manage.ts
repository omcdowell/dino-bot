/**
 * Bot management on the host (build 31): the home state file (pins, archive) and bot files
 * (create, rename, avatar, AGENTS.md). Archive only hides: no folder is deleted, no timer stopped.
 *
 * Every write goes to a temp file and is renamed into place. The home state file is copied to
 * `.home.json.bak` before each write; .bot.json and avatar.png keep a `.bak` of the version they
 * replace.
 */
import { existsSync, readFileSync } from "node:fs";
import { copyFile, mkdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import {
  AVATAR_UPLOAD_MAX,
  EMPTY_HOME_STATE,
  HomeStateSchema,
  ITEM_KEY_RE,
  MAX_PINS,
  botIdFor,
  setArchived,
  setPinned,
  type HomeState,
} from "../shared/manage";
import { SONNET_COMPACTOR } from "../shared/compactor";
import { BOT_ID_RE } from "../shared/rooms/schema";
import { agentsMdFor } from "../shared/templates";
import { engineById, engineOfProvider, readChatSetting, runnableProvider, writeChatSetting, type ChatRun, type EngineEntry } from "../shared/engines";
import { menuEngine, summariesInfo } from "../shared/engine-menu";
import { readSettingsAt, type HostModels, type ModelPick } from "./settings";
import { findClaude } from "./cc/launch";
import { botRunner, compactorChosen, isClaudeCompactor, parseRunner, resolveRunner, summaryRunners, type CompactorRunner } from "./cc/compactor-runner";
import { ccCompactorPick } from "./cc/setup-models";
import { latestSonnet } from "./cc/latest-sonnet";
import { AVATAR_PACK, AvatarJsonSchema, parseAvatar, randomDefaultAvatar, type AvatarJson } from "../shared/avatar";
import {
  AVATAR_JSON_FILE,
  AVATAR_PNG_SIZE,
  AVATAR_RENDER_DIR,
  AVATAR_SIZES,
  avatarJsonHash,
  pruneRenders,
  renderAvatar,
  renderFileName,
  resvgRenderer,
  type AvatarRender,
  type AvatarRenderer,
  type SaveAvatarResult,
} from "./avatar-store";

export const HOME_FILE = ".home.json";
const PROFILE_FILE = ".optchat-profile";
const META_FILE = ".bot.json";
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/** Refused edit; the message is shown to the owner as is. */
export class ManageError extends Error {}

async function atomicWrite(path: string, data: string | Buffer, mode = 0o600): Promise<void> {
  const tmp = `${path}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(tmp, data, { mode });
  await rename(tmp, path);
}

async function modeOf(path: string, fallback: number): Promise<number> {
  try {
    return (await stat(path)).mode & 0o777;
  } catch {
    return fallback;
  }
}

/** Drops unknown keys, bad keys and pins past the cap; a file that does not parse reads as null. */
export function normaliseHomeState(raw: unknown): HomeState | null {
  const parsed = HomeStateSchema.safeParse(raw);
  if (!parsed.success) return null;
  const pins = [...new Set(parsed.data.pins.filter((k) => ITEM_KEY_RE.test(k)))]
    .filter((k) => !(k in parsed.data.archived))
    .slice(0, MAX_PINS);
  const archived = Object.fromEntries(Object.entries(parsed.data.archived).filter(([k]) => ITEM_KEY_RE.test(k)));
  return { v: 1, pins, archived };
}

/**
 * `<bots root>/.home.json`. With no file the featured bot is pinned (today's home), so the first
 * read after the update looks the same as before. Writes are serialised in this process.
 */
export class HomeStateFile {
  private tail: Promise<unknown> = Promise.resolve();
  constructor(
    private readonly root: string,
    private readonly path = join(root, HOME_FILE),
  ) {}

  /** `featured`: the bot pinned when there is no file yet. */
  async read(featured: string | null): Promise<HomeState> {
    let text: string;
    try {
      text = await readFile(this.path, "utf8");
    } catch {
      return { ...EMPTY_HOME_STATE, pins: featured ? [`bot:${featured}`] : [] };
    }
    try {
      return normaliseHomeState(JSON.parse(text)) ?? EMPTY_HOME_STATE;
    } catch {
      return EMPTY_HOME_STATE;
    }
  }

  private update(featured: string | null, change: (state: HomeState) => HomeState): Promise<HomeState> {
    const run = this.tail.catch(() => undefined).then(async () => {
      const before = await this.read(featured);
      const after = change(before);
      if (after === before && existsSync(this.path)) return before;
      if (existsSync(this.path)) await copyFile(this.path, `${this.path}.bak`);
      await atomicWrite(this.path, `${JSON.stringify(after, null, 2)}\n`, await modeOf(this.path, 0o600));
      return after;
    });
    this.tail = run.catch(() => undefined);
    return run;
  }

  pin(featured: string | null, key: string, pinned: boolean): Promise<HomeState> {
    return this.update(featured, (state) => setPinned(state, key, pinned));
  }

  archive(featured: string | null, key: string, archived: boolean, now = new Date()): Promise<HomeState> {
    return this.update(featured, (state) => setArchived(state, key, archived, now.toISOString()));
  }

  /** Drops a deleted item's pin and archive entry. */
  forget(featured: string | null, key: string): Promise<HomeState> {
    return this.update(featured, (state) => {
      if (!state.pins.includes(key) && !(key in state.archived)) return state;
      const { [key]: _gone, ...archived } = state.archived;
      return { ...state, pins: state.pins.filter((k) => k !== key), archived };
    });
  }
}

/** `<dir>/avatar.json`, shape-checked; null when missing or unreadable. */
export async function readAvatarJsonAt(dir: string): Promise<AvatarJson | null> {
  try {
    const parsed = AvatarJsonSchema.safeParse(JSON.parse(await readFile(join(dir, AVATAR_JSON_FILE), "utf8")));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

/** A `data:image/png;base64,…` upload as PNG bytes; throws when it is not a PNG or too large. */
export function decodePng(dataUri: string): Buffer {
  const prefix = "data:image/png;base64,";
  if (!dataUri.startsWith(prefix)) throw new ManageError("The avatar must be a PNG.");
  const bytes = Buffer.from(dataUri.slice(prefix.length), "base64");
  if (!bytes.subarray(0, 8).equals(PNG_SIGNATURE)) throw new ManageError("The avatar is not a PNG.");
  if (bytes.length > AVATAR_UPLOAD_MAX) throw new ManageError("The avatar is too large.");
  return bytes;
}

/**
 * Host steps a bot made in the app still needs. None since release/app: pi-optchat does git init and
 * .gitignore at its first checkpoint and runs on defaults without config.json; the bot-dm block is
 * written at create; the first chat starts at create (intro) or on first open. Kept for older apps,
 * which show the list in their toast.
 */
export const CREATE_MISSING_STEPS: string[] = [];

/** Chat model picked at create (Paseo provider string, e.g. "optchat/anthropic/claude-sonnet-5-5"). */
export interface ChatChoice {
  provider: string;
  thinkingOptionId?: string;
}

export interface CreateBotInput {
  name: string;
  /** Full AGENTS.md text (the sheet's Advanced editor). Empty: built from template + purpose. */
  agentsMd?: string;
  template?: string;
  purpose?: string;
  avatar?: string;
  /** A designed avatar (avatar.json, AV1); rendered on the host. Not together with `avatar`. */
  avatarJson?: unknown;
  chat?: ChatChoice;
}

export interface BotFilesOptions {
  /** Bots root (`~/bots`). */
  root: string;
  /** OptChat data home (`OPTCHAT_HOME`, else `~/.optchat`). */
  optchatHome?: string;
  /** SVG -> PNG for designed avatars (default: resvg-js, loaded on first use). */
  renderer?: () => Promise<AvatarRenderer>;
  /** Picks the default avatar of a bot created without one (DA1; default Math.random). */
  random?: () => number;
  /** pi's folder (sign-ins in auth.json) for the compactor a bot gets before setup chose one (signInCompactor). */
  piAgentDir?: string;
  /** Test seam: whether this computer has Claude Code (default: findClaude). */
  claudeCode?: () => boolean;
}

/**
 * pi-optchat's own default (`src/profiles.ts`), shown only when neither the profile nor the host
 * (setup's "Choose models", settings `models.compaction`) names a compactor.
 */
export const DEFAULT_COMPACTOR = SONNET_COMPACTOR;

/**
 * The compactor a new bot gets when the host has none chosen yet (setup's "Choose models" not done), from what is
 * signed in (the owner, 15 Nov: "default compactor model should be sonnet 5.5 medium if claude, sol 6.1 low if
 * chatgpt. anything else is not common enough to need defaults we can just let the user choose"):
 *   a bot on Claude Code (optchat-cc), or pi signed in to Anthropic   the newest Sonnet, medium
 *   pi signed in to ChatGPT (openai-codex)                            GPT-6.1 Sol, low
 *   anything else                                                     none: the user picks (no config.json yet)
 * Claude first when both are signed in (as pi-optchat's model-defaults.ts PREFERENCE).
 */
export const CLAUDE_COMPACTOR: CompactorChoice = SONNET_COMPACTOR;
export const CHATGPT_COMPACTOR: CompactorChoice = { provider: "openai-codex", model: "gpt-6.1-sol", thinking: "low" };

/** Providers pi is signed in to: the keys of auth.json in pi's folder (PI_CODING_AGENT_DIR, else ~/.pi/agent). */
export function piSignIns(piAgentDir: string): string[] {
  try {
    const auth = JSON.parse(readFileSync(join(piAgentDir, "auth.json"), "utf8")) as unknown;
    return auth && typeof auth === "object" && !Array.isArray(auth) ? Object.keys(auth) : [];
  } catch {
    return [];
  }
}

export function signInCompactor(input: { chatProvider?: string | null; piSignIns: readonly string[] }): CompactorChoice | null {
  const cc = engineOfProvider(input.chatProvider)?.id === "claude-code";
  if (cc || input.piSignIns.includes("anthropic")) return { ...CLAUDE_COMPACTOR };
  if (input.piSignIns.includes("openai-codex")) return { ...CHATGPT_COMPACTOR };
  return null;
}

export const defaultPiAgentDir = (env: NodeJS.ProcessEnv = process.env) => env.PI_CODING_AGENT_DIR?.trim() || join(homedir(), ".pi", "agent");

/** A settings ModelPick as an OptChat ModelChoice (a model without effort runs with "off"). */
export function choiceOf(raw: ModelPick | null): CompactorChoice | null {
  // A Claude Code pick (setup's "Choose models") as the anthropic/claude-… model Claude Code runs (server/cc/setup-models.ts).
  const pick = raw ? ccCompactorPick(raw) : null;
  return pick ? { provider: pick.provider, model: pick.model, thinking: (pick.thinking ?? "off") as CompactorChoice["thinking"] } : null;
}

/**
 * OptChat profile config.json from the host's models: `compactor` (compaction role) and the
 * upstream-required `subagent` (workers role). null when setup has not chosen yet.
 */
export function hostProfileConfig(models: HostModels): { compactor: CompactorChoice; subagent: CompactorChoice } | null {
  const compactor = choiceOf(models.compaction);
  if (!compactor) return null;
  return { compactor, subagent: choiceOf(models.workers) ?? compactor };
}
/** How long the Edit sheet waits for the list of models to say what "the newest Sonnet" is now. */
const RESOLVE_MS = 2_000;

const sameChoice = (a: CompactorChoice, b: CompactorChoice | null) => !!b && a.provider === b.provider && a.model === b.model && a.thinking === b.thinking;
const THINKING = new Set(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);

export interface CompactorChoice {
  provider: string;
  model: string;
  thinking: "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";
}

/**
 * Where a bot's summaries run (FF1, AS1; server/cc/compactor-runner.ts): `runner` is the bot's own setting (profile
 * config.json `compactorRunner`, "auto" when it has none or its engine cannot take it), `effectiveRunner` what that
 * means now (with the engine, the model and the host default), `ccBot` whether the bot runs on Claude Code, `summaries`
 * its engine and the runners it may pick (absent for pi bots: pi-optchat writes their summaries).
 */
export type RunnerSetting = "auto" | CompactorRunner;
export interface CompactorRunnerInfo {
  /** For "the newest Sonnet": the exact id it means now. */
  resolvedModel?: string;
  runner: RunnerSetting;
  effectiveRunner: CompactorRunner;
  ccBot: boolean;
  hostRunner: Exclude<CompactorRunner, "engine"> | null;
  /** The profile names a compactor of the bot's own, so "auto" on an engine with its own completion runs that one. */
  compactorChosen: boolean;
  summaries?: { engine: string; label: string; how: string | null; choices: RunnerSetting[]; model: string | null; claude?: string; claudeThen?: string; noClaude?: boolean };
  /** The host has Claude Code (a Claude compactor runs on it, whatever the engine). */
  claudeCode: boolean;
}

function compactorOf(value: unknown): CompactorChoice | null {
  if (!value || typeof value !== "object") return null;
  const v = value as Record<string, unknown>;
  if (typeof v.provider !== "string" || typeof v.model !== "string" || typeof v.thinking !== "string") return null;
  if (!THINKING.has(v.thinking)) return null;
  return { provider: v.provider, model: v.model, thinking: v.thinking as CompactorChoice["thinking"] };
}

export class BotFiles {
  private readonly root: string;
  private readonly optchatHome: string;
  private readonly renderer: () => Promise<AvatarRenderer>;
  private readonly random: () => number;
  private readonly piAgentDir: string;
  private readonly claudeCode: () => boolean;
  /** avatar.json saves run one at a time per bot, so the revision check and the writes cannot interleave. */
  private readonly avatarTails = new Map<string, Promise<unknown>>();
  constructor(options: BotFilesOptions) {
    this.root = options.root;
    this.renderer = options.renderer ?? resvgRenderer;
    this.random = options.random ?? Math.random;
    this.optchatHome = resolve(options.optchatHome ?? process.env.OPTCHAT_HOME ?? join(homedir(), ".optchat"));
    this.piAgentDir = options.piAgentDir ?? defaultPiAgentDir();
    this.claudeCode = options.claudeCode ?? (() => findClaude(process.env) !== null);
  }

  private botDir(botId: string): string {
    if (!BOT_ID_RE.test(botId)) throw new ManageError(`Not a bot id: ${botId}`);
    return join(this.root, botId);
  }

  /** The OptChat profile named by the bot's `.optchat-profile` (fallback: the bot id). */
  async profileDir(botId: string): Promise<string> {
    let profile = botId;
    try {
      profile = (await readFile(join(this.botDir(botId), PROFILE_FILE), "utf8")).trim() || botId;
    } catch {
      throw new ManageError(`Unknown bot: ${botId}`);
    }
    if (!BOT_ID_RE.test(profile)) throw new ManageError(`Bad profile name for ${botId}: ${profile}`);
    return join(this.optchatHome, "profiles", profile);
  }

  async agentsMd(botId: string): Promise<{ text: string; mtimeMs: number | null }> {
    const path = join(await this.profileDir(botId), "AGENTS.md");
    try {
      const [text, info] = await Promise.all([readFile(path, "utf8"), stat(path)]);
      return { text, mtimeMs: info.mtimeMs };
    } catch {
      return { text: "", mtimeMs: null };
    }
  }

  async writeAgentsMd(botId: string, text: string, baseMtimeMs: number | null): Promise<void> {
    const dir = await this.profileDir(botId);
    const path = join(dir, "AGENTS.md");
    let current: number | null = null;
    try {
      current = (await stat(path)).mtimeMs;
    } catch {
      current = null;
    }
    if (current !== baseMtimeMs) {
      throw new ManageError("AGENTS.md changed on the host since you opened it. Close and open Edit again.");
    }
    await mkdir(dir, { recursive: true, mode: 0o700 });
    await atomicWrite(path, text, await modeOf(path, 0o600));
  }

  /** The profile's compactor (config.json), or the host's when it names none; and where it runs. */
  async compactor(botId: string): Promise<CompactorChoice & { isDefault: boolean } & CompactorRunnerInfo> {
    const path = join(await this.profileDir(botId), "config.json");
    let raw: unknown;
    try {
      raw = JSON.parse(await readFile(path, "utf8"));
    } catch {
      return this.withRunner(botId, { ...(await this.hostCompactor(botId)), isDefault: true }, null, this.followsClaude());
    }
    const record = raw as Record<string, unknown> | null;
    const choice = compactorOf(record?.compactor);
    const bot = parseRunner(record?.compactorRunner);
    return this.withRunner(botId, choice ? { ...choice, isDefault: false } : { ...(await this.hostCompactor(botId)), isDefault: true }, bot, choice ? compactorChosen(record) : this.followsClaude());
  }

  /** A profile that names no compactor runs the host's Claude one on Claude Code, on every engine (memory-host.ts). */
  private followsClaude(): boolean {
    return isClaudeCompactor(choiceOf(readSettingsAt(this.root).models.compaction));
  }

  private async resolved(botId: string, choice: CompactorChoice): Promise<{ resolvedModel?: string }> {
    if (choice.provider !== SONNET_COMPACTOR.provider || choice.model !== SONNET_COMPACTOR.model) return {};
    const dir = this.botDir(botId);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<string>((done) => (timer = setTimeout(() => done(latestSonnet.shown(dir, process.env)), RESOLVE_MS)));
    const ids = latestSonnet.candidates(dir, process.env).then((list) => list[0]!, () => latestSonnet.shown(dir, process.env));
    return { resolvedModel: await Promise.race([ids, late]).finally(() => clearTimeout(timer)) };
  }

  private async withRunner<T extends CompactorChoice>(botId: string, choice: T, bot: CompactorRunner | null, chosen: boolean): Promise<T & CompactorRunnerInfo> {
    const host = readSettingsAt(this.root).compactorRunner;
    const { engine, chat } = await this.botEngine(botId);
    const entry = menuEngine(engine?.id);
    const own = entry?.summaries.runner === "engine";
    const { runner } = resolveRunner({ bot, compactor: choice, host, ownEngine: own, compactorChosen: chosen });
    const setting = botRunner(bot, own);
    const claudeCode = this.claudeCode();
    const summaries = entry ? summariesInfo(entry, chat, claudeCode) : null;
    return { ...choice, ...(await this.resolved(botId, choice)), runner: setting ?? "auto", effectiveRunner: runner, ccBot: engine?.id === "claude-code", hostRunner: host, claudeCode, compactorChosen: chosen, ...(summaries ? { summaries } : {}) };
  }

  /**
   * The engine the bot's chat runs on: its .bot.json `chat`; with none, Claude Code when it has a Claude Code engine
   * state (a bot from before U6), else pi (the host's bot model is a pi model).
   */
  private async botEngine(botId: string): Promise<{ engine: EngineEntry | null; chat: ChatRun | null }> {
    const chat = readChatSetting((await this.readMeta(botId)).chat);
    if (chat) return { engine: engineOfProvider(chat.provider), chat };
    return { engine: engineById(existsSync(join(this.root, ".cc", botId, "engine.json")) ? "claude-code" : "pi"), chat: null };
  }

  /** The host's compactor (setup), else the sign-in default for this bot (signInCompactor), else pi-optchat's own. */
  private async hostCompactor(botId: string): Promise<CompactorChoice> {
    const chat = readChatSetting((await this.readMeta(botId)).chat);
    return (
      choiceOf(readSettingsAt(this.root).models.compaction) ??
      signInCompactor({ chatProvider: chat?.provider ?? null, piSignIns: piSignIns(this.piAgentDir) }) ?? { ...DEFAULT_COMPACTOR }
    );
  }

  /**
   * Writes `compactor` into the profile's config.json, keeping every other key in place (old file
   * kept as config.json.bak). A profile without config.json gets pi-optchat's minimal one. A file
   * that does not parse is refused, never replaced. pi-optchat (feat/model-scope) re-reads it on
   * the next summary; older pi-optchat on the next start of the bot.
   */
  async setCompactor(botId: string, choice: CompactorChoice, runner?: RunnerSetting): Promise<CompactorChoice & { isDefault: boolean } & CompactorRunnerInfo> {
    const next = compactorOf(choice);
    if (!next) throw new ManageError("Pick a model and a thinking level.");
    const dir = await this.profileDir(botId);
    if (!existsSync(dir)) throw new ManageError(`No OptChat profile for ${botId}.`);
    if (runner !== undefined && runner !== "auto") {
      // Only a runner this bot's engine offers (AS1): "engine" needs an engine with its own completion.
      const { engine } = await this.botEngine(botId);
      const offered = summaryRunners(engine) ?? [];
      if (parseRunner(runner) !== runner) throw new ManageError(`Not a compactor runner: ${String(runner)}`);
      if (!offered.includes(runner))
        throw new ManageError(`${engine?.label ?? "This"} bots cannot run summaries on "${runner}" (choices: ${offered.join(", ") || "none"}).`);
    }
    const path = join(dir, "config.json");
    const models = readSettingsAt(this.root).models;
    // The host's own setting saved again (the sheet saves the model with the runner): the bot goes on following it.
    const asHost = sameChoice(next, choiceOf(models.compaction));
    let follows = false;
    let config: Record<string, unknown>;
    let text: string | null = null;
    try {
      text = await readFile(path, "utf8");
    } catch {
      text = null;
    }
    if (text === null) {
      follows = asHost;
      config = { ...(follows ? {} : { compactor: next }), subagent: choiceOf(models.workers) ?? next };
    } else {
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch {
        throw new ManageError("The profile's config.json does not parse. Fix it on the host first.");
      }
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new ManageError("The profile's config.json is not an object. Fix it on the host first.");
      }
      config = parsed as Record<string, unknown>;
      follows = asHost && config.compactor === undefined;
      if (!follows) config.compactor = next;
      // The owner's pick: no longer setup's copy of the host default (`setup: true`), so it counts as the bot's own
      // compactor (compactorChosen) and a later "Choose models" (onboarding.applyToBots) leaves it.
      if (!follows) delete config.setup;
      await copyFile(path, `${path}.bak`);
    }
    // The runner (FF1, AS1): "auto" removes the key, a runner this bot's engine offers sets it, none given leaves it.
    if (runner === "auto") delete config.compactorRunner;
    else if (runner !== undefined) config.compactorRunner = runner;
    await atomicWrite(path, `${JSON.stringify(config, null, 2)}\n`, await modeOf(path, 0o600));
    return this.withRunner(botId, { ...next, isDefault: follows }, parseRunner(config.compactorRunner), follows ? this.followsClaude() : compactorChosen(config));
  }

  private async readMeta(botId: string): Promise<Record<string, unknown>> {
    try {
      const raw = JSON.parse(await readFile(join(this.botDir(botId), META_FILE), "utf8")) as unknown;
      return raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
    } catch {
      return {};
    }
  }

  /** The bot's chat setting (.bot.json `chat`) as the run it names; null when none can run (the host's bot model). */
  async chat(botId: string): Promise<ChatRun | null> {
    const dir = this.botDir(botId);
    if (!existsSync(join(dir, PROFILE_FILE))) throw new ManageError(`Unknown bot: ${botId}`);
    return readChatSetting((await this.readMeta(botId)).chat);
  }

  /**
   * Writes the bot's chat setting; the one it replaces stays as `chatBefore` (the rollback: put it back as `chat`).
   * Resolves whether the run changed (engine, model or thinking).
   */
  async setChat(botId: string, run: ChatRun): Promise<boolean> {
    if (!runnableProvider(run.provider)) throw new ManageError(`No engine runs ${run.provider}`);
    const dir = this.botDir(botId);
    if (!existsSync(join(dir, PROFILE_FILE))) throw new ManageError(`Unknown bot: ${botId}`);
    const meta = await this.readMeta(botId);
    const before = readChatSetting(meta.chat);
    const same = before?.provider === run.provider && (before?.thinkingOptionId ?? "") === (run.thinkingOptionId ?? "");
    if (same) return false;
    await this.updateMeta(botId, { chat: writeChatSetting(run), ...(meta.chat ? { chatBefore: meta.chat } : {}) });
    return true;
  }

  /** Merges `patch` into `.bot.json`, keeping every other key; the old file goes to `.bot.json.bak`. */
  async updateMeta(botId: string, patch: Record<string, unknown>): Promise<void> {
    const path = join(this.botDir(botId), META_FILE);
    const meta = { ...(await this.readMeta(botId)), ...patch };
    if (existsSync(path)) await copyFile(path, `${path}.bak`);
    await atomicWrite(path, `${JSON.stringify(meta)}\n`, await modeOf(path, 0o664));
  }

  /** Writes `<bot>/avatar.png` (old one kept as avatar.png.bak) and points `.bot.json` at it. */
  async setAvatar(botId: string, dataUri: string): Promise<void> {
    const bytes = decodePng(dataUri);
    const path = join(this.botDir(botId), "avatar.png");
    if (existsSync(path)) await copyFile(path, `${path}.bak`);
    await atomicWrite(path, bytes, await modeOf(path, 0o644));
    const meta = await this.readMeta(botId);
    if (meta.avatar !== "avatar.png") await this.updateMeta(botId, { avatar: "avatar.png" });
  }

  /** The stored avatar.json (shape-checked only, so an avatar from an older pack still reads); null without one. */
  async avatarJson(botId: string): Promise<AvatarJson | null> {
    const dir = this.botDir(botId);
    if (!existsSync(join(dir, PROFILE_FILE))) throw new ManageError(`Unknown bot: ${botId}`);
    return readAvatarJsonAt(dir);
  }

  /**
   * Saves a designed avatar (spec §3). Kept only when its revision is above the stored one; a resend of the
   * stored save (same revision, same picture) answers ok with `unchanged` and writes nothing. Bad ids or a
   * newer pack than the host's: `invalid`. Unknown bot: throws.
   */
  async saveAvatarJson(botId: string, input: unknown): Promise<SaveAvatarResult> {
    const dir = this.botDir(botId);
    const run = (this.avatarTails.get(botId) ?? Promise.resolve()).catch(() => undefined).then(async (): Promise<SaveAvatarResult> => {
      if (!existsSync(join(dir, PROFILE_FILE))) throw new ManageError(`Unknown bot: ${botId}`);
      const parsed = parseAvatar(input, AVATAR_PACK);
      if (!parsed.ok) return { ok: false, reason: "invalid", error: parsed.error, packVersion: AVATAR_PACK.packVersion };
      const avatar = parsed.avatar;
      const hash = avatarJsonHash(avatar);
      const stored = await readAvatarJsonAt(dir);
      const storedHash = stored ? avatarJsonHash(stored) : null;
      if (stored && avatar.revision <= stored.revision) {
        if (avatar.revision === stored.revision && hash === storedHash) {
          return { ok: true, reason: "saved", revision: stored.revision, hash, unchanged: true, renderMs: null };
        }
        return { ok: false, reason: "stale", revision: stored.revision, hash: storedHash };
      }
      const rendered = await renderAvatar(avatar, await this.renderer());
      await this.writeDesigned(dir, avatar, rendered, storedHash);
      return { ok: true, reason: "saved", revision: avatar.revision, hash, unchanged: false, renderMs: rendered.ms };
    });
    const tail = run.catch(() => undefined);
    this.avatarTails.set(botId, tail);
    void tail.then(() => {
      if (this.avatarTails.get(botId) === tail) this.avatarTails.delete(botId);
    });
    return run;
  }

  /**
   * Writes a rendered avatar into `dir`: the renders, avatar.png (+ .bak), `.bot.json` avatar, then avatar.json
   * (+ .bak) last, so a crash part way leaves the old avatar.json and a resend redoes the save. Then drops renders
   * other than this picture's and `previousHash`'s.
   */
  private async writeDesigned(dir: string, avatar: AvatarJson, rendered: AvatarRender, previousHash: string | null): Promise<void> {
    const renders = join(dir, AVATAR_RENDER_DIR);
    await mkdir(renders, { recursive: true, mode: 0o755 });
    for (const size of AVATAR_SIZES) {
      await atomicWrite(join(renders, renderFileName(rendered.hash, size)), rendered.pngs[size], 0o644);
    }
    const png = join(dir, "avatar.png");
    if (existsSync(png)) await copyFile(png, `${png}.bak`);
    await atomicWrite(png, rendered.pngs[AVATAR_PNG_SIZE], await modeOf(png, 0o644));
    const meta = join(dir, META_FILE);
    let current: Record<string, unknown> = {};
    try {
      const raw = JSON.parse(await readFile(meta, "utf8")) as unknown;
      if (raw && typeof raw === "object" && !Array.isArray(raw)) current = raw as Record<string, unknown>;
    } catch {
      current = {};
    }
    if (current.avatar !== "avatar.png") {
      if (existsSync(meta)) await copyFile(meta, `${meta}.bak`);
      await atomicWrite(meta, `${JSON.stringify({ ...current, avatar: "avatar.png" })}\n`, await modeOf(meta, 0o664));
    }
    const json = join(dir, AVATAR_JSON_FILE);
    if (existsSync(json)) await copyFile(json, `${json}.bak`);
    await atomicWrite(json, `${JSON.stringify(avatar)}\n`, await modeOf(json, 0o644));
    await pruneRenders(renders, [rendered.hash, previousHash]);
  }

  async rename(botId: string, name: string): Promise<void> {
    const trimmed = name.trim();
    if (!trimmed) throw new ManageError("Give it a name.");
    if (!existsSync(join(this.botDir(botId), PROFILE_FILE))) throw new ManageError(`Unknown bot: ${botId}`);
    await this.updateMeta(botId, { name: trimmed });
  }

  /**
   * A new bot from its name: the folder id comes from the name ("Tweety Bird" -> tweety-bird) and
   * must be free both under the bots root and among the OptChat profiles.
   */
  async create(input: CreateBotInput): Promise<{ botId: string; missing: string[] }> {
    const name = input.name.trim();
    const botId = botIdFor(name);
    if (!botId || !BOT_ID_RE.test(botId)) throw new ManageError("Use letters or numbers in the name.");
    const dir = join(this.root, botId);
    const profile = join(this.optchatHome, "profiles", botId);
    if (existsSync(dir)) throw new ManageError(`A bot folder ${botId} already exists.`);
    if (existsSync(profile)) throw new ManageError(`An OptChat profile ${botId} already exists.`);
    if (input.avatar && input.avatarJson !== undefined) throw new ManageError("Send a picture or a designed avatar, not both.");
    let designed: { avatar: AvatarJson; rendered: AvatarRender } | null = null;
    if (input.avatarJson !== undefined) {
      const parsed = parseAvatar(input.avatarJson, AVATAR_PACK);
      if (!parsed.ok) throw new ManageError(`The avatar is not valid: ${parsed.error}`);
      designed = { avatar: parsed.avatar, rendered: await renderAvatar(parsed.avatar, await this.renderer()) };
    } else if (!input.avatar) {
      // DA1: no picture and no design: one of the pack's characters at random, in its default look (own colours, own
      // accessory), saved as a phone save is (revision 0, so the app's own save right after create replaces it).
      const fallback = randomDefaultAvatar(AVATAR_PACK, this.random);
      try {
        designed = { avatar: fallback, rendered: await renderAvatar(fallback, await this.renderer()) };
      } catch {
        designed = null; // no resvg on this host: the bot is still made, and bots.list shows a stable default
      }
    }
    const avatar = designed ? designed.rendered.pngs[AVATAR_PNG_SIZE] : input.avatar ? decodePng(input.avatar) : null;
    // An engine of the table with a model it can run (shared/engines.ts: pi needs one, Claude Code may use its own).
    if (input.chat && !runnableProvider(input.chat.provider)) throw new ManageError("Pick an OptChat model.");
    const body = input.agentsMd?.trim() ? input.agentsMd : agentsMdFor({ name, template: input.template, purpose: input.purpose });
    // Only the bot's own text: the bot-dm, worker, room and house rules are the "DinoBot bot" prompt section (bot-prompt.ts).
    const agentsMd = body.endsWith("\n") ? body : `${body}\n`;
    await mkdir(profile, { recursive: true, mode: 0o700 });
    await atomicWrite(join(profile, "AGENTS.md"), agentsMd);
    // Under a Claude default a new bot follows the host's setting: its config.json names no compactor. Another model is
    // copied, as pi in a plain terminal does not see the host's setting and would take an unset one for Sonnet. Before setup
    // chose one, it gets the sign-in default (Claude: the newest Sonnet, medium, ChatGPT: GPT-6.1 Sol low; else none, the user picks).
    // `setup: true`: the host's models, not the bot's own, so a later "Choose models" updates it (onboarding.applyToBots).
    const hostModels = readSettingsAt(this.root).models;
    const signedIn = signInCompactor({ chatProvider: input.chat?.provider ?? null, piSignIns: piSignIns(this.piAgentDir) });
    const fromHost = hostProfileConfig(hostModels);
    const hostConfig = fromHost ? (isClaudeCompactor(fromHost.compactor) ? { subagent: fromHost.subagent } : fromHost) : signedIn ? { compactor: signedIn, subagent: choiceOf(hostModels.workers) ?? signedIn } : null;
    if (hostConfig) await atomicWrite(join(profile, "config.json"), `${JSON.stringify({ ...hostConfig, setup: true }, null, 2)}\n`, 0o600);
    await mkdir(join(dir, "dm"), { recursive: true, mode: 0o700 });
    if (avatar && !designed) await atomicWrite(join(dir, "avatar.png"), avatar, 0o644);
    await atomicWrite(
      join(dir, META_FILE),
      `${JSON.stringify({
        name,
        order: 10,
        icon: "Bot",
        ...(avatar ? { avatar: "avatar.png" } : {}),
        // `chat.engine` and its model, with the older `chat.provider` kept beside them for a rollback.
        ...(input.chat ? { chat: writeChatSetting(input.chat) } : {}),
      })}\n`,
      0o664,
    );
    if (designed) await this.writeDesigned(dir, designed.avatar, designed.rendered, null);
    // Last: the profile marker is what makes the folder a bot (discoverBots).
    await atomicWrite(join(dir, PROFILE_FILE), `${botId}\n`);
    return { botId, missing: [...CREATE_MISSING_STEPS] };
  }

  /**
   * Delete bot (release/app): nothing is erased. The bot folder and its OptChat profile move to
   * `<bots root>/.trash/<id>-<time>/` (bot/ and profile/), so a mistake can be undone by moving them
   * back. The caller archives the bot's chats first and removes it from the home state. Refused
   * while a group still has the bot as a member.
   */
  async remove(botId: string, groupsWithBot: string[] = [], now = new Date()): Promise<{ trash: string }> {
    const dir = this.botDir(botId);
    if (!existsSync(join(dir, PROFILE_FILE))) throw new ManageError(`Unknown bot: ${botId}`);
    if (groupsWithBot.length) {
      throw new ManageError(`Remove ${botId} from ${groupsWithBot.join(", ")} first.`);
    }
    const profile = await this.profileDir(botId);
    const trash = join(this.root, ".trash", `${botId}-${now.toISOString().replace(/[:.]/g, "-")}`);
    // Never follow a symlinked bot folder out of the bots root.
    if (!realpathSync(dir).startsWith(realpathSync(this.root))) throw new ManageError(`${botId} is outside the bots root.`);
    await mkdir(trash, { recursive: true, mode: 0o700 });
    if (existsSync(profile)) await rename(profile, join(trash, "profile"));
    await rename(dir, join(trash, "bot"));
    return { trash };
  }
}
