/**
 * Bot management sheets on the phone home (build 31): new / edit bot (name, avatar, AGENTS.md),
 * new / edit group chat (name, members, leads) and Archived (Unarchive).
 *
 * AV3: on apps that pass SvgXml, the avatar opens the avatar designer (client/avatar-designer.tsx). Its Save
 * is queued at once as avatar.json (client/avatar-outbox.ts): an edited bot's new avatar shows straight away
 * and is sent when the host answers; a new bot's is queued right after Create. "Use a photo" stays.
 */
import { useRpc } from "@getpaseo/plugin/client";
import type { PluginTheme } from "@getpaseo/plugin";
import { Icon, Modal, TextInput, useToast } from "@getpaseo/plugin/client/react-native";
import { useEffect, useMemo, useState, type ReactNode } from "react";
import { ActivityIndicator, Image, Platform, Pressable, Text, View } from "react-native";
import type { ChatRun } from "../shared/engines";
import type { CompactorRunner } from "../shared/compactor-runner";
import { chatOfPick, engineChanges, menuEngine, menuNote, pickChanged, pickOfChat, summariesInfo, summariesLine, type EngineMenuEntry, type MenuPick } from "../shared/engine-menu";
import { BOT_TEMPLATES, agentsMdFor, suggestedTemplate, type TemplateId } from "../shared/templates";
import {
  botsAgentsMdRpc,
  botsCompactorRpc,
  botsCreateRpc,
  botsDeleteRpc,
  botsSetCompactorRpc,
  botsUpdateRpc,
  botsChatRpc,
  botsSetChatRpc,
  roomsCreateRpc,
  roomsRenameRpc,
  type Compactor,
  type CompactorRunnerSetting,
  type SummariesInfo,
} from "../shared/manage-rpc";
import {
  compactorAfterPick,
  compactorLabel,
  compactorName,
  pickerCompactor,
  ownEngine,
  runnerLabel,
  runnerNote,
  selfClaudeNote,
  type ShownCompactor,
  runnerPreview,
} from "../shared/compactor";
import { roomsSetMembersRpc } from "../shared/rooms/rpc";
import type { Bot } from "../shared/rpc";
import { BotAvatar } from "./bot-avatar";
import { GroupAvatar } from "./group-avatar";
import { avatarFor, toGroup } from "./group-data";
import { avatarStack } from "./group-format";
import type { RoomSummary } from "./group-types";
import type { ArchivedItem } from "./manage-format";
import { leadHint, toggleLead, toggleMember } from "./manage-format";
import { EngineModelMenu } from "./engine-model-menu";
import type { HostExtras } from "./manage-data";
import { accentFill, accentOn, accentText } from "./accent";
import { AVATAR_PACK, type AvatarJson } from "../shared/avatar";
import { designerSvgs } from "./avatar-designer-svg";
import { AvatarDesigner } from "./avatar-designer";
import { defaultLook, lookFromAvatar, toAvatarJson, type Look } from "./avatar-designer-state";
import { useAvatarApi } from "./avatar-api";
import { noteHostRevision, saveStatus } from "./avatar-outbox";
import { useBotAvatarEntry, useSaveAvatar, writeOutbox } from "./avatar-outbox-data";
import { useQueryClient } from "@tanstack/react-query";

type Colors = PluginTheme["colors"];
const MONO = Platform.select({ ios: "Menlo", android: "monospace", default: "ui-monospace, Menlo, monospace" });
const GROUP_SHEET_NOTE = "Messages without an @name go to the lead(s). The group appears on home with its members' avatars.";
const message = (cause: unknown) => (cause instanceof Error ? cause.message : String(cause));

/** The edited bot's avatar save, in words (null: nothing to say). */
function avatarSaveLine(status: ReturnType<typeof saveStatus>, error?: string): string | null {
  switch (status) {
    case "queued":
      return "Avatar saved on this phone. It is sent to your computer when it answers.";
    case "stale":
      return "A newer avatar was saved from another device, so this one was not used.";
    case "invalid":
      return `Your computer could not use this avatar${error ? `: ${error}` : "."}`;
    default:
      return null;
  }
}

function Label({ children, c, right }: { children: ReactNode; c: Colors; right?: ReactNode }) {
  return (
    <View style={{ flexDirection: "row", alignItems: "center", marginTop: 18, marginBottom: 8 }}>
      <Text style={{ flex: 1, fontSize: 14, color: c.foregroundMuted }}>{children}</Text>
      {right}
    </View>
  );
}

function Field({ value, onChange, placeholder, c, testID }: { value: string; onChange(v: string): void; placeholder: string; c: Colors; testID: string }) {
  return (
    <TextInput
      testID={testID}
      value={value}
      onChangeText={onChange}
      placeholder={placeholder}
      placeholderTextColor={c.foregroundMuted}
      autoCorrect={false}
      style={{
        fontSize: 17,
        color: c.foreground,
        backgroundColor: c.surface2,
        borderWidth: 1,
        borderColor: c.border,
        borderRadius: 14,
        paddingHorizontal: 16,
        paddingVertical: 12,
      }}
    />
  );
}

/** Cancel + primary, at the bottom of every sheet. */
function Actions({ c, primary, disabled, busy, onPrimary, onCancel, testID }: {
  c: Colors;
  primary: string;
  disabled: boolean;
  busy: boolean;
  onPrimary(): void;
  onCancel(): void;
  testID: string;
}) {
  return (
    <View style={{ flexDirection: "row", gap: 12, marginTop: 22 }}>
      <Pressable
        accessibilityRole="button"
        onPress={onCancel}
        style={{ flex: 1, alignItems: "center", paddingVertical: 14, borderRadius: 999, backgroundColor: c.surface2 }}
      >
        <Text style={{ fontSize: 16, color: c.foreground }}>Cancel</Text>
      </Pressable>
      <Pressable
        accessibilityRole="button"
        testID={testID}
        disabled={disabled || busy}
        onPress={onPrimary}
        style={{ flex: 1, alignItems: "center", paddingVertical: 14, borderRadius: 999, backgroundColor: c.foreground, opacity: disabled ? 0.35 : 1 }}
      >
        {busy ? <ActivityIndicator color={c.surface0} /> : <Text style={{ fontSize: 16, fontWeight: "600", color: c.surface0 }}>{primary}</Text>}
      </Pressable>
    </View>
  );
}

function ErrorLine({ text, c }: { text: string | null; c: Colors }) {
  return text ? <Text style={{ color: c.statusDanger, marginTop: 12, fontSize: 14 }}>{text}</Text> : null;
}

// ---------- bot ----------

/**
 * Compaction model: the OptChat profile's `compactor` (writes memory summaries). The model comes
 * from the app's own picker (Scoped / All), so it is the same list as the chat's model.
 */
function CompactorField({
  c,
  serverId,
  value,
  dirty,
  extras,
  onChange,
}: {
  c: Colors;
  serverId: string;
  value: ShownCompactor | null;
  dirty: boolean;
  extras: HostExtras;
  onChange(next: ShownCompactor): void;
}) {
  const Picker = extras.ModelPickerField;
  return (
    <View testID="bots-sheet-compactor">
      <Label
        c={c}
        right={dirty ? <Text style={{ fontSize: 13, fontWeight: "600", color: c.statusWarning }}>● Unsaved changes</Text> : null}
      >
        Compaction model
      </Label>
      {value === null ? (
        <ActivityIndicator color={c.foregroundMuted} style={{ marginVertical: 12 }} />
      ) : Picker ? (
        <View style={{ backgroundColor: c.surface2, borderWidth: 1, borderColor: c.border, borderRadius: 14, paddingHorizontal: 12, paddingVertical: 6 }}>
          <Picker
            serverId={serverId}
            provider="optchat"
            // The newest Sonnet: its name and version now; the picker itself shows the exact model.
            label={compactorName(value) === value.model ? undefined : compactorName(value)}
            modelId={pickerCompactor(value)}
            thinkingId={value.thinking}
            thinkingLabel="Thinking"
            testID="bots-sheet-compactor-picker"
            onChange={({ modelId, thinkingId }) => {
              const next = compactorAfterPick(value, modelId, thinkingId);
              if (next) onChange(next);
            }}
          />
        </View>
      ) : (
        <Text style={{ fontSize: 15, color: c.foreground }}>{compactorLabel(value)}</Text>
      )}
      <Text style={{ marginTop: 8, fontSize: 13, color: c.foregroundMuted }}>
        {Picker
          ? "Writes this bot's memory summaries. Used from the next summary."
          : "Writes this bot's memory summaries. Update the Paseo app to change it here."}
      </Text>
    </View>
  );
}

/** A new bot's menu before a pick: pi, no model (the host's default bot model). */
const NO_PICK: MenuPick = { provider: "optchat", model: null };

/**
 * Where the summaries run (FF1, AS1), for bots whose engine offers a choice (bots.compactor `summaries`). Claude Code
 * bots: Claude Code (the bot's own session, Claude models only) or pi; Automatic is pi for a non-Claude model, else the
 * host default. Bots on an engine with its own completion (Antigravity): that engine (`agy -p`, its summary model) or
 * pi; Automatic is the engine. The chip for the engine's own runner carries the engine's name.
 */
function CompactorRunnerField({
  c,
  value,
  compactor,
  hostRunner,
  engine,
  chosen = false,
  onChange,
}: {
  c: Colors;
  value: CompactorRunnerSetting;
  compactor: ShownCompactor;
  hostRunner: CompactorRunner | null;
  engine: SummariesInfo;
  /** The bot's profile names its own compactor (bots.compactor `compactorChosen`). */
  chosen?: boolean;
  onChange(next: CompactorRunnerSetting): void;
}) {
  const effective = runnerPreview(value, compactor, hostRunner, engine, chosen);
  const own = ownEngine(engine);
  return (
    <View testID="bots-sheet-compactor-runner" style={{ marginTop: own ? 14 : 12 }}>
      <Text style={{ fontSize: 13, fontWeight: "600", color: c.foregroundMuted, marginBottom: 6 }}>Summaries run on</Text>
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
        {engine.choices.map((id) => {
          const on = id === value;
          return (
            <Pressable
              key={id}
              accessibilityRole="button"
              accessibilityState={{ selected: on }}
              testID={`bots-sheet-compactor-runner-${id}`}
              onPress={() => onChange(id)}
              style={{
                paddingHorizontal: 14,
                paddingVertical: 8,
                borderRadius: 999,
                borderWidth: 1,
                borderColor: on ? accentFill(c) : c.border,
                backgroundColor: on ? accentFill(c) : c.surface2,
              }}
            >
              <Text style={{ fontSize: 15, fontWeight: on ? "600" : "400", color: on ? accentOn(c) : c.foreground }}>{runnerLabel(id, engine)}</Text>
            </Pressable>
          );
        })}
      </View>
      <Text testID="bots-sheet-compactor-runner-note" style={{ marginTop: 8, fontSize: 13, color: c.foregroundMuted }}>
        {runnerNote(value, compactor, effective, engine, chosen)}
      </Text>
    </View>
  );
}

/**
 * The Edit sheet's summaries section (AS1): where the bot's memory summaries run and, when that is pi or Claude Code,
 * on which compaction model. Follows the engine picked above: before Save, a newly picked engine's default is stated.
 */
function SummariesFields({
  c,
  serverId,
  extras,
  compactor,
  compactorDirty,
  onCompactor,
  runner,
  loadedRunner,
  onRunner,
  pickedEngine,
  claudeCode,
  chosen,
}: {
  c: Colors;
  serverId: string;
  extras: HostExtras;
  compactor: ShownCompactor | null;
  compactorDirty: boolean;
  onCompactor(next: ShownCompactor): void;
  runner: CompactorRunnerSetting | null;
  loadedRunner: { runner: CompactorRunnerSetting; hostRunner: CompactorRunner | null; engine: SummariesInfo; chosen?: boolean } | null;
  onRunner(next: CompactorRunnerSetting): void;
  /** The engine picked in the sheet (null: not known yet). */
  pickedEngine: EngineMenuEntry | null;
  /** The host has Claude Code: a Claude compaction model runs on it (undefined: an older host). */
  claudeCode: boolean | undefined;
  /** The profile names its own compaction model (bots.compactor `compactorChosen`). */
  chosen: boolean;
}) {
  const saved = loadedRunner?.engine ?? null;
  const field = <CompactorField c={c} serverId={serverId} value={compactor} dirty={compactorDirty} extras={extras} onChange={onCompactor} />;
  const line = (text: string) => (
    <Text testID="bots-sheet-summaries-line" style={{ marginTop: 14, fontSize: 13, color: c.foregroundMuted }}>
      {text}
    </Text>
  );
  // An engine with its own completion, picked but not saved: what Automatic will do with the bot's compaction model.
  const ownLine = (picked: EngineMenuEntry) => {
    const info = summariesInfo(picked, null, claudeCode);
    if (!chosen || !compactor || !info) return summariesLine(picked);
    return runnerNote("auto", compactor, runnerPreview("auto", compactor, null, info, true), info, true);
  };
  // Another engine picked, not saved yet: who writes its summaries (from the engine menu); the choice comes after Save.
  if (pickedEngine && saved && pickedEngine.id !== saved.engine) {
    if (pickedEngine.summaries.runner === "engine") return line(`${ownLine(pickedEngine)} You can change this after saving.`);
    if (pickedEngine.summaries.runner === "self") return (
      <>
        {line(selfClaudeNote(pickedEngine.summaries, compactor, claudeCode === true) ?? summariesLine(pickedEngine))}
        {field}
      </>
    );
    return field;
  }
  // pi bots: pi-optchat writes the summaries, on the compaction model.
  if (pickedEngine?.summaries.runner === "self") return (
    <>
      {line(selfClaudeNote(pickedEngine.summaries, compactor, claudeCode === true) ?? summariesLine(pickedEngine))}
      {field}
    </>
  );
  // A host from before AS1 (no `summaries`) with a bot on an engine that summarises itself: what it does, no choice.
  if (!saved && pickedEngine?.summaries.runner === "engine") return line(ownLine(pickedEngine));
  if (!saved || !runner || !compactor) return field;
  const chips = <CompactorRunnerField c={c} value={runner} compactor={compactor} hostRunner={loadedRunner!.hostRunner} engine={saved} chosen={loadedRunner!.chosen === true} onChange={onRunner} />;
  if (!ownEngine(saved)) return (
    <>
      {field}
      {chips}
    </>
  );
  // Own engine: the choice first; the compaction model only matters when pi writes the summaries.
  const effective = runnerPreview(runner, compactor, loadedRunner!.hostRunner, saved, loadedRunner!.chosen === true);
  return (
    <>
      {chips}
      {effective === "pi" ? <View style={{ marginTop: 6 }}>{field}</View> : null}
    </>
  );
}

/** Starter template chips (New bot): label + one line; a coordinator is suggested, never required. */
function TemplatePicker({ c, value, onChange }: { c: Colors; value: TemplateId; onChange(next: TemplateId): void }) {
  const selected = BOT_TEMPLATES.find((t) => t.id === value);
  return (
    <View testID="bots-sheet-templates">
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
        {BOT_TEMPLATES.map((t) => {
          const on = t.id === value;
          return (
            <Pressable
              key={t.id}
              accessibilityRole="button"
              accessibilityState={{ selected: on }}
              testID={`bots-sheet-template-${t.id}`}
              onPress={() => onChange(t.id)}
              style={{
                paddingHorizontal: 14,
                paddingVertical: 8,
                borderRadius: 999,
                borderWidth: 1,
                borderColor: on ? accentFill(c) : c.border,
                backgroundColor: on ? accentFill(c) : c.surface2,
              }}
            >
              <Text style={{ fontSize: 15, fontWeight: on ? "600" : "400", color: on ? accentOn(c) : c.foreground }}>{t.label}</Text>
            </Pressable>
          );
        })}
      </View>
      {selected ? <Text style={{ marginTop: 8, fontSize: 13, color: c.foregroundMuted }}>{selected.blurb}</Text> : null}
    </View>
  );
}

/** Delete bot: type the name to confirm. Nothing is erased on the host; the folder goes to ~/bots/.trash. */
function DeleteBot({ c, bot, onDeleted }: { c: Colors; bot: Bot; onDeleted(): void }) {
  const remove = useRpc(botsDeleteRpc);
  const [armed, setArmed] = useState(false);
  const [typed, setTyped] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (!armed) {
    return (
      <Pressable accessibilityRole="button" testID="bots-sheet-delete" onPress={() => setArmed(true)} style={{ marginTop: 28, alignItems: "center" }}>
        <Text style={{ fontSize: 16, fontWeight: "600", color: c.statusDanger }}>Delete bot</Text>
      </Pressable>
    );
  }
  const go = async () => {
    setBusy(true);
    setError(null);
    try {
      await remove({ botId: bot.id, confirmName: typed });
      onDeleted();
    } catch (cause) {
      setError(message(cause));
    } finally {
      setBusy(false);
    }
  };
  return (
    <View testID="bots-sheet-delete-confirm" style={{ marginTop: 28, padding: 14, borderRadius: 14, borderWidth: 1, borderColor: c.statusDanger }}>
      <Text style={{ fontSize: 14, color: c.foreground }}>
        {`Delete ${bot.name}? Its chats are archived and its folder moves to the trash folder on your computer (~/bots/.trash), so it can be restored there. Type ${bot.name} to confirm.`}
      </Text>
      <View style={{ marginTop: 10 }}>
        <Field testID="bots-sheet-delete-name" value={typed} onChange={setTyped} placeholder={bot.name} c={c} />
      </View>
      <ErrorLine text={error} c={c} />
      <View style={{ flexDirection: "row", gap: 12, marginTop: 12 }}>
        <Pressable accessibilityRole="button" onPress={() => setArmed(false)} style={{ flex: 1, alignItems: "center", paddingVertical: 12, borderRadius: 999, backgroundColor: c.surface2 }}>
          <Text style={{ fontSize: 15, color: c.foreground }}>Keep</Text>
        </Pressable>
        <Pressable
          accessibilityRole="button"
          testID="bots-sheet-delete-go"
          disabled={busy || typed.trim() !== bot.name.trim()}
          onPress={() => void go()}
          style={{ flex: 1, alignItems: "center", paddingVertical: 12, borderRadius: 999, backgroundColor: c.statusDanger, opacity: typed.trim() === bot.name.trim() ? 1 : 0.35 }}
        >
          {busy ? <ActivityIndicator color={c.surface0} /> : <Text style={{ fontSize: 15, fontWeight: "600", color: c.surface0 }}>Delete</Text>}
        </Pressable>
      </View>
    </View>
  );
}

export function BotSheet({
  open,
  bot,
  theme,
  extras,
  serverId,
  botCount = 1,
  onClose,
  onSaved,
}: {
  open: boolean;
  /** Null: New bot. */
  bot: Bot | null;
  theme: PluginTheme;
  extras: HostExtras;
  /** The host the sheet edits (the model picker lists its catalogue). */
  serverId: string;
  /** Bots on the host now; with none the sheet suggests a coordinator. */
  botCount?: number;
  onClose(): void;
  onSaved(): void;
}) {
  const c = theme.colors;
  const toast = useToast();
  const loadAgents = useRpc(botsAgentsMdRpc);
  const loadCompactor = useRpc(botsCompactorRpc);
  const saveCompactor = useRpc(botsSetCompactorRpc);
  const [compactor, setCompactor] = useState<ShownCompactor | null>(null);
  const [loadedCompactor, setLoadedCompactor] = useState<ShownCompactor | null>(null);
  // Where summaries run (FF1, AS1): bots whose engine offers a choice (Claude Code, Antigravity); null on pi bots.
  const [runner, setRunner] = useState<CompactorRunnerSetting | null>(null);
  const [loadedRunner, setLoadedRunner] = useState<{ runner: CompactorRunnerSetting; hostRunner: CompactorRunner | null; engine: SummariesInfo; chosen?: boolean } | null>(
    null,
  );
  // The host runs a Claude compaction model on Claude Code (bots.compactor `claudeCode`).
  const [claudeCode, setClaudeCode] = useState<boolean | undefined>(undefined);
  const [chosen, setChosen] = useState(false);
  const create = useRpc(botsCreateRpc);
  const update = useRpc(botsUpdateRpc);
  const loadChat = useRpc(botsChatRpc);
  const setChat = useRpc(botsSetChatRpc);
  // Edited bot: its saved chat (.bot.json `chat`); undefined while loading or on a host without bots.chat.
  const [savedChat, setSavedChat] = useState<ChatRun | null | undefined>(undefined);
  const [name, setName] = useState("");
  const [avatar, setAvatar] = useState<string | null>(null);
  const [agents, setAgents] = useState("");
  const [loaded, setLoaded] = useState<{ text: string; mtimeMs: number | null } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // New bot only: template, purpose, chat model, intro, and the AGENTS.md editor under Advanced.
  const [template, setTemplate] = useState<TemplateId>("blank");
  const [purpose, setPurpose] = useState("");
  // The engine / model / thinking menu's pick (New bot: the chat to create; Edit bot: against the saved chat).
  const [chatPick, setChatPick] = useState<MenuPick>(NO_PICK);
  const [intro, setIntro] = useState(true);
  const [advanced, setAdvanced] = useState(false);
  // Avatar designer (AV3): open, a new bot's designed look (queued after Create), the host's avatar.json.
  const queryClient = useQueryClient();
  const avatarApi = useAvatarApi();
  const saveAvatar = useSaveAvatar();
  const avatarEntry = useBotAvatarEntry(bot?.id);
  const [designing, setDesigning] = useState(false);
  const [designed, setDesigned] = useState<Look | null>(null);
  const [hostAvatar, setHostAvatar] = useState<AvatarJson | null>(null);
  const designedXml = useMemo(() => (designed ? designerSvgs(AVATAR_PACK, designed).full : null), [designed]);

  useEffect(() => {
    if (!open) return;
    setName(bot?.name ?? "");
    setAvatar(null);
    setDesigning(false);
    setDesigned(null);
    setHostAvatar(null);
    setError(null);
    setLoaded(null);
    setTemplate(suggestedTemplate(botCount));
    setPurpose("");
    setChatPick(NO_PICK);
    setIntro(true);
    setAdvanced(false);
    setAgents("");
    setCompactor(null);
    setLoadedCompactor(null);
    setRunner(null);
    setLoadedRunner(null);
    setClaudeCode(undefined);
    setChosen(false);
    setSavedChat(undefined);
    if (!bot) return;
    let live = true;
    loadChat({ botId: bot.id })
      .then(({ chat }) => {
        if (!live) return;
        setSavedChat(chat);
        const pick = pickOfChat(chat);
        if (pick) setChatPick(pick.model?.modelId ? pick : { provider: pick.provider, model: null });
      })
      .catch(() => {});
    // The host's avatar.json (to start the designer from it, and so the next save's revision goes above it).
    avatarApi
      .get({ botId: bot.id })
      .then(({ avatar: stored }) => {
        if (!live || !stored) return;
        writeOutbox(queryClient, (box) => noteHostRevision(box, bot.id, stored.revision));
        setHostAvatar(stored);
      })
      .catch(() => {});
    loadCompactor({ botId: bot.id })
      .then(({ isDefault: _isDefault, runner: savedRunner, effectiveRunner: _effective, ccBot, hostRunner, compactorChosen, summaries, claudeCode: hasClaudeCode, ...result }) => {
        if (!live) return;
        setLoadedCompactor(result);
        setCompactor(result);
        setClaudeCode(hasClaudeCode);
        setChosen(compactorChosen === true);
        // A host from before AS1 sends no `summaries`; Claude Code bots had the choice there (FF1): from the engine menu.
        const claude = ccBot ? menuEngine("claude-code") : null;
        const engine = summaries ?? (claude ? summariesInfo(claude, null) : null);
        if (engine && savedRunner && engine.choices.includes(savedRunner)) {
          setLoadedRunner({ runner: savedRunner, hostRunner: hostRunner ?? null, engine, chosen: compactorChosen === true });
          setRunner(savedRunner);
        }
      })
      .catch(() => {});
    loadAgents({ botId: bot.id })
      .then((result) => {
        if (!live) return;
        setLoaded(result);
        setAgents(result.text);
      })
      .catch((cause) => live && setError(message(cause)));
    return () => {
      live = false;
    };
  }, [open, bot?.id]);

  const agentsDirty = bot ? loaded !== null && agents !== loaded.text : false;
  const runnerDirty = !!runner && !!loadedRunner && runner !== loadedRunner.runner;
  const compactorDirty =
    (!!compactor && !!loadedCompactor && compactorLabel(compactor) !== compactorLabel(loadedCompactor)) || runnerDirty;
  const chatDirty = !!bot && savedChat !== undefined && pickChanged(savedChat, chatPick);
  const dirty =
    !!avatar || !!designed || (bot ? name.trim() !== bot.name || agentsDirty || compactorDirty || chatDirty : name.trim().length > 0);
  const pick = async () => {
    if (!extras.pickImage) return;
    try {
      const picked = await extras.pickImage({ square: true, maxSize: 384 });
      if (picked) {
        setAvatar(picked.dataUri);
        setDesigned(null);
      }
    } catch (cause) {
      setError(message(cause));
    }
  };
  const save = async () => {
    setBusy(true);
    setError(null);
    try {
      if (bot) {
        await update({
          botId: bot.id,
          ...(name.trim() !== bot.name ? { name: name.trim() } : {}),
          ...(agentsDirty && loaded ? { agentsMd: { text: agents, baseMtimeMs: loaded.mtimeMs } } : {}),
          ...(avatar ? { avatar } : {}),
        });
        if (compactorDirty && compactor) await saveCompactor({ botId: bot.id, compactor: { provider: compactor.provider, model: compactor.model, thinking: compactor.thinking }, ...(runnerDirty && runner ? { runner } : {}) });
        const chat = chatDirty ? chatOfPick(chatPick) : undefined;
        if (chat) await setChat({ botId: bot.id, chat });
        const newChat = !!chat && engineChanges(savedChat, chat);
        toast.show(newChat ? `${name.trim()} saved. A new chat starts on the new engine.` : `${name.trim()} saved`, { variant: "success" });
      } else {
        // Empty AGENTS.md: the host builds it from template + purpose (and adds the bot-dm block).
        const chat = chatOfPick(chatPick);
        const created = await create({
          name: name.trim(),
          agentsMd: advanced ? agents : "",
          template,
          ...(purpose.trim() ? { purpose: purpose.trim() } : {}),
          ...(chat ? { chat } : {}),
          intro,
          ...(avatar ? { avatar } : {}),
        });
        if (designed) saveAvatar(created.botId, toAvatarJson(designed, AVATAR_PACK, 0), null);
        toast.show(intro ? `${name.trim()} created. Saying hello…` : `${name.trim()} created`, { variant: "success" });
      }
      extras.haptic("success");
      onSaved();
      onClose();
    } catch (cause) {
      setError(message(cause));
    } finally {
      setBusy(false);
    }
  };

  const Svg = extras.SvgXml;
  /** Where the designer starts: this sheet's unsaved design, else the newest avatar.json known (this phone's
   *  last save or the host's), else Emmet in his box cap. */
  const designerStart = (): Look => {
    if (designed) return designed;
    const mine = avatarEntry?.saved ?? null;
    const newest = mine && (!hostAvatar || mine.revision >= hostAvatar.revision) ? mine : hostAvatar;
    return (newest && lookFromAvatar(newest, AVATAR_PACK)) ?? defaultLook(AVATAR_PACK);
  };
  const onDesigned = (look: Look) => {
    setDesigning(false);
    setAvatar(null);
    if (!bot) {
      setDesigned(look);
      return;
    }
    // Edited bot: saved now (optimistic, queued), not with the sheet's Save.
    saveAvatar(bot.id, toAvatarJson(look, AVATAR_PACK, 0), bot.avatarHash ?? null);
    extras.haptic("success");
    toast.show("Avatar saved", { variant: "success" });
  };
  const changeAvatar = () => (Svg ? setDesigning(true) : void pick());
  const avatarLine = bot ? avatarSaveLine(saveStatus(avatarEntry), avatarEntry?.dropped?.error) : null;

  return (
    <Modal title={bot ? "Edit bot" : "New bot"} open={open} onOpenChange={(next) => !next && onClose()}>
      <Modal.Content contentContainerStyle={{ paddingHorizontal: 20, paddingTop: 8, paddingBottom: 28, gap: 0 }}>
        <View style={{ alignItems: "center", marginTop: 8 }}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Change avatar"
            testID="bots-sheet-avatar"
            disabled={!extras.pickImage && !Svg}
            onPress={changeAvatar}
          >
            {avatar ? (
              <Image source={{ uri: avatar }} style={{ width: 96, height: 96 }} resizeMode="contain" />
            ) : designedXml && Svg ? (
              <Svg xml={designedXml} width={96} height={96} />
            ) : bot ? (
              <BotAvatar bot={bot} size={96} theme={theme} />
            ) : (
              <View style={{ width: 96, height: 96, borderRadius: 30, backgroundColor: c.surface2, alignItems: "center", justifyContent: "center" }}>
                <Icon name="Bot" size={44} color={c.foregroundMuted} />
              </View>
            )}
            {extras.pickImage || Svg ? (
              <View
                style={{
                  position: "absolute",
                  right: -6,
                  bottom: -6,
                  width: 30,
                  height: 30,
                  borderRadius: 15,
                  backgroundColor: c.surface2,
                  alignItems: "center",
                  justifyContent: "center",
                }}
              >
                <Icon name={Svg ? "Pencil" : "Camera"} size={16} color={c.foreground} />
              </View>
            ) : null}
          </Pressable>
          {Svg ? (
            <View style={{ flexDirection: "row", alignItems: "center", gap: 18, marginTop: 12 }}>
              <Pressable onPress={() => setDesigning(true)} hitSlop={8} testID="bots-sheet-design-avatar">
                <Text style={{ fontSize: 16, fontWeight: "600", color: accentText(c) }}>Design avatar</Text>
              </Pressable>
              {extras.pickImage ? (
                <Pressable onPress={() => void pick()} hitSlop={8} testID="bots-sheet-photo">
                  <Text style={{ fontSize: 15, color: c.foregroundMuted }}>Use a photo</Text>
                </Pressable>
              ) : null}
            </View>
          ) : extras.pickImage ? (
            <Pressable onPress={() => void pick()} hitSlop={8}>
              <Text style={{ marginTop: 12, fontSize: 16, fontWeight: "600", color: accentText(c) }}>
                {bot ? "Change avatar" : "Choose avatar"}
              </Text>
            </Pressable>
          ) : (
            <Text style={{ marginTop: 12, fontSize: 13, color: c.foregroundMuted }}>Update the Paseo app to change the avatar.</Text>
          )}
          {avatarLine ? (
            <Text testID="bots-sheet-avatar-status" style={{ marginTop: 8, fontSize: 13, color: c.foregroundMuted, textAlign: "center" }}>
              {avatarLine}
            </Text>
          ) : null}
        </View>
        <Label c={c}>Name</Label>
        <Field testID="bots-sheet-name" value={name} onChange={setName} placeholder="Bot name" c={c} />
        {!bot ? (
          <>
            <Label c={c}>{`What is ${name.trim() || "it"} for?`}</Label>
            <Field testID="bots-sheet-purpose" value={purpose} onChange={setPurpose} placeholder="e.g. Plans my week and keeps my reading list" c={c} />
            <Label c={c}>Starts from</Label>
            <TemplatePicker c={c} value={template} onChange={setTemplate} />
            {botCount === 0 ? (
              <Text style={{ marginTop: 6, fontSize: 13, color: c.foregroundMuted }}>
                Tip: a coordinator can hand work to your other bots later. Pick any template you like.
              </Text>
            ) : null}
            {extras.ModelPickerField ? (
              <>
                <Label c={c}>Model</Label>
                <EngineModelMenu c={c} extras={extras} serverId={serverId} value={chatPick} note={menuNote("new", null, chatPick)} onChange={setChatPick} />
              </>
            ) : null}
            <Pressable
              accessibilityRole="switch"
              accessibilityState={{ checked: intro }}
              testID="bots-sheet-intro"
              onPress={() => setIntro(!intro)}
              style={{ flexDirection: "row", alignItems: "center", marginTop: 18, gap: 10 }}
            >
              <Icon name={intro ? "SquareCheck" : "Square"} size={20} color={intro ? accentText(c) : c.foregroundMuted} />
              <Text style={{ flex: 1, fontSize: 15, color: c.foreground }}>{`${name.trim() || "The bot"} says hello when it is created`}</Text>
            </Pressable>
            <Pressable
              accessibilityRole="button"
              testID="bots-sheet-advanced"
              onPress={() => {
                if (!advanced) setAgents(agentsMdFor({ name, template, purpose }));
                setAdvanced(!advanced);
              }}
              style={{ flexDirection: "row", alignItems: "center", marginTop: 18, gap: 6 }}
            >
              <Icon name={advanced ? "ChevronDown" : "ChevronRight"} size={16} color={c.foregroundMuted} />
              <Text style={{ fontSize: 14, color: c.foregroundMuted }}>Advanced: edit AGENTS.md</Text>
            </Pressable>
          </>
        ) : null}
        {bot || advanced ? (
        <>
        <Label
          c={c}
          right={
            agentsDirty ? <Text style={{ fontSize: 13, fontWeight: "600", color: c.statusWarning }}>● Unsaved changes</Text> : null
          }
        >
          AGENTS.md
        </Label>
        {bot && loaded === null && !error ? (
          <ActivityIndicator color={c.foregroundMuted} style={{ marginVertical: 24 }} />
        ) : (
          <TextInput
            testID="bots-sheet-agents"
            value={agents}
            onChangeText={setAgents}
            multiline
            autoCapitalize="none"
            autoCorrect={false}
            textAlignVertical="top"
            scrollEnabled={false}
            style={{
              minHeight: 260,
              fontFamily: MONO,
              fontSize: 13,
              lineHeight: 19,
              color: c.foreground,
              backgroundColor: c.surface1,
              borderWidth: 1,
              borderColor: c.border,
              borderRadius: 14,
              padding: 14,
            }}
          />
        )}
        </>
        ) : null}
        {bot && savedChat !== undefined && extras.ModelPickerField ? (
          <View testID="bots-sheet-chat">
            <Label
              c={c}
              right={chatDirty ? <Text style={{ fontSize: 13, fontWeight: "600", color: c.statusWarning }}>● Unsaved changes</Text> : null}
            >
              Engine and model
            </Label>
            <EngineModelMenu c={c} extras={extras} serverId={serverId} value={chatPick} note={menuNote("edit", savedChat, chatPick)} onChange={setChatPick} />
          </View>
        ) : null}
        {bot ? (
          <SummariesFields
            c={c}
            serverId={serverId}
            extras={extras}
            compactor={compactor}
            compactorDirty={compactorDirty}
            onCompactor={setCompactor}
            runner={runner}
            loadedRunner={loadedRunner}
            claudeCode={claudeCode}
            chosen={chosen}
            onRunner={setRunner}
            pickedEngine={savedChat === undefined ? null : menuEngine(chatPick.provider)}
          />
        ) : null}
        {!bot ? (
          <Text style={{ marginTop: 10, fontSize: 13, color: c.foregroundMuted }}>
            The new bot appears on home straight away. Edits to AGENTS.md apply from its next message.
          </Text>
        ) : null}
        <ErrorLine text={error} c={c} />
        <Actions
          c={c}
          testID="bots-sheet-save"
          primary={bot ? "Save" : "Create"}
          disabled={!name.trim() || !dirty}
          busy={busy}
          onPrimary={() => void save()}
          onCancel={onClose}
        />
        {bot ? (
          <DeleteBot
            c={c}
            bot={bot}
            onDeleted={() => {
              toast.show(`${bot.name} deleted`, { variant: "success" });
              extras.haptic("success");
              onSaved();
              onClose();
            }}
          />
        ) : null}
      </Modal.Content>
      {Svg && designing ? (
        <AvatarDesigner
          open={designing}
          botName={name.trim() || bot?.name || "New bot"}
          initial={designerStart()}
          pack={AVATAR_PACK}
          theme={theme}
          Svg={Svg}
          onCancel={() => setDesigning(false)}
          onSave={onDesigned}
        />
      ) : null}
    </Modal>
  );
}

// ---------- group ----------

export function GroupSheet({
  open,
  group,
  bots,
  theme,
  extras,
  onClose,
  onSaved,
}: {
  open: boolean;
  /** Null: New group chat. */
  group: RoomSummary | null;
  /** Bots that can be members (archived ones left out by the caller). */
  bots: readonly Bot[];
  theme: PluginTheme;
  extras: HostExtras;
  onClose(): void;
  onSaved(): void;
}) {
  const c = theme.colors;
  const toast = useToast();
  const create = useRpc(roomsCreateRpc);
  const rename = useRpc(roomsRenameRpc);
  const setMembers = useRpc(roomsSetMembersRpc);
  const [name, setName] = useState("");
  const [edit, setEdit] = useState<{ members: string[]; leads: string[] }>({ members: [], leads: [] });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setName(group?.name ?? "");
    setEdit(group ? { members: toGroup(group).members, leads: toGroup(group).leads } : { members: [], leads: [] });
    setError(null);
  }, [open, group?.id]);

  const before = group ? toGroup(group) : null;
  const membersChanged =
    !before || before.members.join() !== edit.members.join() || before.leads.slice().sort().join() !== edit.leads.slice().sort().join();
  const nameChanged = !group || name.trim() !== group.name;
  const valid = name.trim().length > 0 && edit.members.length >= 2 && edit.leads.length >= 1;
  const save = async () => {
    setBusy(true);
    setError(null);
    try {
      if (!group) {
        await create({ name: name.trim(), members: edit.members, leads: edit.leads });
        toast.show(`${name.trim()} created`, { variant: "success" });
      } else {
        if (nameChanged) await rename({ groupId: group.id, name: name.trim() });
        if (membersChanged) await setMembers({ groupId: group.id, members: edit.members, leads: edit.leads });
        toast.show(`${name.trim()} saved`, { variant: "success" });
      }
      extras.haptic("success");
      onSaved();
      onClose();
    } catch (cause) {
      setError(message(cause));
    } finally {
      setBusy(false);
    }
  };
  // Members of an edited group stay listed even if archived since.
  const listed = [...bots, ...(group ? (before?.members ?? []).filter((id) => !bots.some((b) => b.id === id)).map((id) => avatarFor(id, group, []) as Bot) : [])];

  return (
    <Modal title={group ? "Edit group chat" : "New group chat"} open={open} onOpenChange={(next) => !next && onClose()}>
      <Modal.Content contentContainerStyle={{ paddingHorizontal: 20, paddingTop: 8, paddingBottom: 28, gap: 0 }}>
        <Label c={c}>Name</Label>
        <Field testID="groups-sheet-name" value={name} onChange={setName} placeholder="Group name" c={c} />
        <Label
          c={c}
          right={
            <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
              <Icon name="Crown" size={14} color={c.foregroundMuted} />
              <Text style={{ fontSize: 13, color: c.foregroundMuted }}>{leadHint(Platform.OS)}</Text>
            </View>
          }
        >
          {`Members · ${edit.members.length} selected`}
        </Label>
        {listed.map((bot) => {
          const member = edit.members.includes(bot.id);
          const lead = edit.leads.includes(bot.id);
          return (
            <View key={bot.id} style={{ flexDirection: "row", alignItems: "center", paddingVertical: 8 }}>
              <BotAvatar bot={bot} size={44} theme={theme} />
              <View style={{ flex: 1, marginLeft: 14, flexDirection: "row", alignItems: "center", gap: 8 }}>
                <Text numberOfLines={1} style={{ fontSize: 17, fontWeight: "600", color: c.foreground, flexShrink: 1 }}>
                  {bot.name ?? bot.id}
                </Text>
                {lead ? (
                  <View style={{ flexDirection: "row", alignItems: "center", gap: 4, paddingHorizontal: 8, paddingVertical: 2, borderRadius: 8, backgroundColor: c.surface2 }}>
                    <Icon name="Crown" size={12} color={c.foregroundMuted} />
                    <Text style={{ fontSize: 12, color: c.foregroundMuted }}>lead</Text>
                  </View>
                ) : null}
              </View>
              {member ? (
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={lead ? `${bot.name} is a lead` : `Make ${bot.name} a lead`}
                  testID={`groups-sheet-lead-${bot.id}`}
                  onPress={() => setEdit(toggleLead(edit, bot.id))}
                  style={{ width: 44, height: 44, borderRadius: 22, alignItems: "center", justifyContent: "center", backgroundColor: lead ? c.surface2 : "transparent", marginRight: 10 }}
                >
                  <Icon name="Crown" size={20} color={lead ? c.foreground : c.foregroundMuted} />
                </Pressable>
              ) : null}
              <Pressable
                accessibilityRole="checkbox"
                accessibilityState={{ checked: member }}
                accessibilityLabel={bot.name}
                testID={`groups-sheet-member-${bot.id}`}
                onPress={() => setEdit(toggleMember(edit, bot.id))}
                style={{
                  width: 30,
                  height: 30,
                  borderRadius: 15,
                  borderWidth: member ? 0 : 1.5,
                  borderColor: c.foregroundMuted,
                  backgroundColor: member ? accentFill(c) : "transparent",
                  alignItems: "center",
                  justifyContent: "center",
                }}
              >
                {member ? <Icon name="Check" size={18} color={accentOn(c)} /> : null}
              </Pressable>
            </View>
          );
        })}
        <View style={{ flexDirection: "row", gap: 8, marginTop: 14 }}>
          <Icon name="Info" size={16} color={c.foregroundMuted} />
          <Text style={{ flex: 1, fontSize: 13, color: c.foregroundMuted }}>{GROUP_SHEET_NOTE}</Text>
        </View>
        <ErrorLine text={error} c={c} />
        <Actions
          c={c}
          testID="groups-sheet-save"
          primary={group ? "Save" : "Create"}
          disabled={!valid || (!nameChanged && !membersChanged)}
          busy={busy}
          onPrimary={() => void save()}
          onCancel={onClose}
        />
      </Modal.Content>
    </Modal>
  );
}

// ---------- archived ----------

export function ArchivedSheet({
  open,
  items,
  bots,
  theme,
  onClose,
  onUnarchive,
}: {
  open: boolean;
  items: ArchivedItem<Bot, RoomSummary>[];
  bots: readonly Bot[];
  theme: PluginTheme;
  onClose(): void;
  onUnarchive(key: string): Promise<unknown>;
}) {
  const c = theme.colors;
  const [busy, setBusy] = useState<string | null>(null);
  return (
    <Modal title="Archived" open={open} onOpenChange={(next) => !next && onClose()}>
      <Modal.Content contentContainerStyle={{ paddingHorizontal: 20, paddingTop: 8, paddingBottom: 28, gap: 0 }}>
        <Text style={{ fontSize: 14, color: c.foregroundMuted, marginBottom: 12 }}>
          Archived bots and group chats are hidden from home and the sidebar. Nothing is deleted; their timers and DMs keep
          working.
        </Text>
        {items.length === 0 ? <Text style={{ fontSize: 16, color: c.foregroundMuted, paddingVertical: 20, textAlign: "center" }}>Nothing archived.</Text> : null}
        {items.map((item) => (
          <View key={item.key} style={{ flexDirection: "row", alignItems: "center", paddingVertical: 10 }}>
            {item.kind === "bot" ? (
              <BotAvatar bot={item.bot} size={44} theme={theme} />
            ) : (
              <GroupAvatar stack={avatarStack(toGroup(item.group)).map((id) => avatarFor(id, item.group, bots))} size={44} theme={theme} />
            )}
            <Text numberOfLines={1} style={{ flex: 1, marginLeft: 14, fontSize: 17, fontWeight: "600", color: c.foreground }}>
              {item.kind === "bot" ? item.bot.name : item.group.name}
            </Text>
            <Pressable
              accessibilityRole="button"
              testID={`bots-archived-restore-${item.key}`}
              disabled={busy !== null}
              onPress={() => {
                setBusy(item.key);
                void onUnarchive(item.key).finally(() => setBusy(null));
              }}
              style={{ paddingHorizontal: 14, paddingVertical: 8, borderRadius: 999, backgroundColor: c.surface2 }}
            >
              {busy === item.key ? (
                <ActivityIndicator color={c.foregroundMuted} />
              ) : (
                <Text style={{ fontSize: 15, color: c.foreground }}>Unarchive</Text>
              )}
            </Pressable>
          </View>
        ))}
      </Modal.Content>
    </Modal>
  );
}
