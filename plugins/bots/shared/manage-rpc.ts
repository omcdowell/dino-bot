import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";
import { BOT_ID_RE, GROUP_DESCRIPTION_MAX, GROUP_ID_RE, GROUP_MAX_MEMBERS } from "./rooms/schema";
import { AGENTS_MD_MAX, HomeStateSchema, ItemKeySchema, NAME_MAX } from "./manage";
import { TEMPLATE_IDS } from "./templates";
import { AvatarJsonSchema } from "./avatar/schema";

const NameSchema = z.string().trim().min(1, "Give it a name.").max(NAME_MAX);
const BotIdSchema = z.string().regex(BOT_ID_RE, "not a bot id");
/** `data:image/png;base64,…` from the app's image picker. */
const AvatarSchema = z.string().startsWith("data:image/png;base64,").max(1_100_000);

/** Pins and archive state (`~/bots/.home.json`; with no file: the featured bot pinned, nothing archived). */
export const homeStateRpc = defineRpc({
  name: "home.state",
  input: z.object({}),
  output: HomeStateSchema,
});

export const homePinRpc = defineRpc({
  name: "home.pin",
  input: z.object({ key: ItemKeySchema, pinned: z.boolean() }),
  output: HomeStateSchema,
});

export const homeArchiveRpc = defineRpc({
  name: "home.archive",
  input: z.object({ key: ItemKeySchema, archived: z.boolean() }),
  output: HomeStateSchema,
});

/** The bot's AGENTS.md (OptChat profile) with its mtime, for the edit sheet. */
export const botsAgentsMdRpc = defineRpc({
  name: "bots.agents-md",
  input: z.object({ botId: BotIdSchema }),
  output: z.object({ text: z.string(), mtimeMs: z.number().nullable() }),
});

/**
 * Files only: `~/bots/<id>/` (profile marker, .bot.json, dm/, avatar.png) and the profile's AGENTS.md.
 * `missing` lists the fleet steps the plugin does not do.
 */
export const botsCreateRpc = defineRpc({
  name: "bots.create",
  input: z.object({
    name: NameSchema,
    /** Full AGENTS.md (Advanced). Empty: the host builds it from `template` and `purpose`. */
    agentsMd: z.string().max(AGENTS_MD_MAX),
    avatar: AvatarSchema.optional(),
    /** A designed avatar (avatar.json, AV1), rendered on the host. Not together with `avatar`. Older hosts ignore it. */
    avatarJson: AvatarJsonSchema.optional(),
    /** Starter template id (shared/templates.ts); release/app hosts. Older hosts ignore it. */
    template: z.enum(TEMPLATE_IDS).optional(),
    /** One line: what the bot is for. Goes into AGENTS.md. */
    purpose: z.string().max(500).optional(),
    /** The chat model, e.g. { provider: "optchat/anthropic/claude-sonnet-5-5", thinkingOptionId: "medium" }. */
    chat: z.object({ provider: z.string().min(1).max(200), thinkingOptionId: z.string().max(40).optional() }).optional(),
    /** Start the first chat now and send the intro prompt, so the bot says hello. */
    intro: z.boolean().optional(),
  }),
  output: z.object({ botId: z.string(), missing: z.array(z.string()), agentId: z.string().nullish() }),
});

/**
 * Delete bot: archives its chats, moves its folder and OptChat profile to `~/bots/.trash/` (nothing
 * is erased) and drops its pin. `confirmName` must equal the bot's display name (typed by the user).
 * Refused while a group has the bot as a member.
 */
export const botsDeleteRpc = defineRpc({
  name: "bots.delete",
  input: z.object({ botId: BotIdSchema, confirmName: z.string() }),
  output: z.object({ ok: z.literal(true), trash: z.string(), archivedChats: z.number() }),
});

/**
 * Edit a bot. Only the fields sent change. `agentsMd.baseMtimeMs` is the mtime the sheet loaded; the
 * write is refused when the file changed since (the bot may have edited it).
 */
export const botsUpdateRpc = defineRpc({
  name: "bots.update",
  input: z.object({
    botId: BotIdSchema,
    name: NameSchema.optional(),
    agentsMd: z.object({ text: z.string().max(AGENTS_MD_MAX), baseMtimeMs: z.number().nullable() }).optional(),
    avatar: AvatarSchema.optional(),
    /**
     * A designed avatar (avatar.json, AV1). Not together with `avatar`. Refused (error) when the host has a newer
     * revision; the designer's own save path is `bots.avatar-save`, which answers that as a result.
     */
    avatarJson: AvatarJsonSchema.optional(),
  }),
  /** `avatarHash`: the designed avatar's content hash, when `avatarJson` was sent. */
  output: z.object({ ok: z.literal(true), avatarHash: z.string().optional() }),
});

/** A bot's chat engine and model as its .bot.json says (`chat`); null: none chosen (the host's bot model). */
const ChatRunSchema = z.object({ provider: z.string().min(1).max(200), thinkingOptionId: z.string().max(40).optional() });
export const botsChatRpc = defineRpc({
  name: "bots.chat",
  input: z.object({ botId: BotIdSchema }),
  output: z.object({ chat: ChatRunSchema.nullable() }),
});

/**
 * Sets the bot's chat engine and model (.bot.json `chat`; the setting it replaces is kept as `chatBefore`, for a
 * rollback). The same engine with another model or thinking level switches the open chat in place (MU1; a daemon
 * without agent setModel starts a new chat instead). Another engine starts a new chat on it (the old one is archived;
 * memory stays in the OptChat profile); refused while the bot is mid-turn on an engine that holds its profile.
 */
export const botsSetChatRpc = defineRpc({
  name: "bots.set-chat",
  input: z.object({ botId: BotIdSchema, chat: ChatRunSchema }),
  output: z.object({ ok: z.literal(true), agentId: z.string().nullable() }),
});

/** New group in `~/bots/.groups.json` (same checks as the members editor). */
export const roomsCreateRpc = defineRpc({
  name: "rooms.create",
  input: z.object({
    name: NameSchema,
    members: z.array(BotIdSchema).min(1).max(GROUP_MAX_MEMBERS + 1),
    leads: z.array(BotIdSchema).max(GROUP_MAX_MEMBERS + 1),
    /** What the group is for; a bot's first message from the group carries it. */
    description: z.string().max(GROUP_DESCRIPTION_MAX).optional(),
  }),
  output: z.object({ groupId: z.string() }),
});

export const roomsRenameRpc = defineRpc({
  name: "rooms.rename",
  /** `description`: set it too ("" removes it); left out, it stays as it is. */
  input: z.object({ groupId: z.string().regex(GROUP_ID_RE, "not a group id"), name: NameSchema, description: z.string().max(GROUP_DESCRIPTION_MAX).optional() }),
  output: z.object({ ok: z.literal(true) }),
});

/** OptChat thinking levels (pi-optchat `THINKING`). */
export const COMPACTOR_THINKING = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
const CompactorSchema = z.object({
  /** Pi provider, e.g. "anthropic" or "openrouter". */
  provider: z.string().min(1),
  /** Pi model id, e.g. "claude-sonnet-5-5" or "z-ai/glm-5.3". */
  model: z.string().min(1),
  thinking: z.enum(COMPACTOR_THINKING),
});
export type Compactor = z.infer<typeof CompactorSchema>;

/**
 * Where a bot's summaries run (FF1, AS1; shared/compactor-runner.ts): "in-session" (a Claude Code bot's own session),
 * "engine" (the bot's own engine's one-shot completion, for engines with caps.complete: Antigravity's `agy -p`), "pi"
 * (the host's pi sign-in, any pi model), or "auto". `summaries.choices` says which a bot may pick.
 */
export const COMPACTOR_RUNNERS = ["auto", "in-session", "engine", "pi"] as const;
export type CompactorRunnerSetting = (typeof COMPACTOR_RUNNERS)[number];
const EFFECTIVE_RUNNERS = ["in-session", "engine", "pi"] as const;
/** The bot's engine as its summaries see it (AS1). */
const SummariesSchema = z.object({
  /** The engine id (`claude-code`, `antigravity`). */
  engine: z.string(),
  /** Its name in the app ("Antigravity"). */
  label: z.string(),
  /** How its own summaries run, in a few words ("agy -p, your Google plan"); null: no own runner (Claude Code: in-session). */
  how: z.string().nullable(),
  /** The runners this bot may pick ("auto" first). */
  choices: z.array(z.enum(COMPACTOR_RUNNERS)),
  /** The model its own engine summarises on (the engine's summary model, else the chat's), null: the engine's default or no own runner. */
  model: z.string().nullable(),
  /** How a Claude compactor runs on this engine, in a few words (CR1: never on pi); absent: older hosts, Claude Code. */
  claude: z.string().optional(),
  /** What runs it when that fails, before the engine's own summary model (Antigravity's own Claude models); absent: nothing. */
  claudeThen: z.string().optional(),
  /** Nothing here can run a Claude compactor (Codex without Claude Code): it runs on the engine's summary model. */
  noClaude: z.boolean().optional(),
});
export type SummariesInfo = z.infer<typeof SummariesSchema>;
/** Optional: an older host sends none (the app then shows no runner choice). */
const CompactorOutputSchema = CompactorSchema.extend({
  isDefault: z.boolean(),
  /** `anthropic/claude-sonnet` (the newest Sonnet): the exact id it means now. Absent for any other model, and older hosts. */
  resolvedModel: z.string().optional(),
  runner: z.enum(COMPACTOR_RUNNERS).optional(),
  effectiveRunner: z.enum(EFFECTIVE_RUNNERS).optional(),
  /** The bot runs on Claude Code (only those have a runner choice before AS1). */
  ccBot: z.boolean().optional(),
  /** The host default (bots settings `compactorRunner`, Claude Code bots); null: none (automatic). */
  hostRunner: z.enum(["in-session", "pi"]).nullable().optional(),
  /** The profile names a compactor of the bot's own (not setup's host default): "auto" on an own engine runs it on pi. */
  compactorChosen: z.boolean().optional(),
  /** The host has Claude Code, on which a Claude compactor runs whatever the bot's engine; absent: older hosts. */
  claudeCode: z.boolean().optional(),
  /** The bot's engine and its runner choices (AS1); absent on pi bots (pi-optchat writes their summaries) and older hosts. */
  summaries: SummariesSchema.optional(),
});

/** The bot's compaction model (OptChat profile config.json `compactor`; `isDefault` when it has none). */
export const botsCompactorRpc = defineRpc({
  name: "bots.compactor",
  input: z.object({ botId: BotIdSchema }),
  output: CompactorOutputSchema,
});

/** Sets the compaction model (and, given, the runner); every other key of config.json stays. Used from the next summary. */
export const botsSetCompactorRpc = defineRpc({
  name: "bots.set-compactor",
  input: z.object({ botId: BotIdSchema, compactor: CompactorSchema, runner: z.enum(COMPACTOR_RUNNERS).optional() }),
  output: CompactorOutputSchema,
});
