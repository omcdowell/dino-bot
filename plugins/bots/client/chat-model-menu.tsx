/**
 * A bot chat's model menu in the composer (MU1), in place of the app's model and thinking controls (Paseo
 * `addAgentModelMenu`; older apps keep their own). The trigger is the app's own composer chip (ComposerModelChip: the
 * engine's glyph, the short model name and the thinking level, as v0.1.22's composer drew them, CO3; apps without it
 * get a short label of the same words). A tap opens the same engine / model / thinking menu as Edit bot
 * (client/engine-model-menu.tsx), with no "Create profile". Apply saves the pick as the bot's setting (bots.set-chat):
 * the same engine switches this chat in place, another engine starts a new chat on it (memory carries over).
 */
import { useRpc } from "@getpaseo/plugin/client";
import type { PluginAgentModelMenuProps } from "@getpaseo/plugin/client";
import * as pluginReactNative from "@getpaseo/plugin/client/react-native";
import { Icon, Modal, useToast } from "@getpaseo/plugin/client/react-native";
import * as pluginUi from "@getpaseo/plugin/client/ui";
import { useState } from "react";
import { ActivityIndicator, Pressable, Text, View } from "react-native";
import { chatOfPick, engineChanges, liveChat, menuNote, pickChanged, chipLabel, type MenuPick } from "../shared/engine-menu";
import { botsSetChatRpc } from "../shared/manage-rpc";
import { BOT_LABEL } from "../shared/rpc";
import { EngineModelMenu } from "./engine-model-menu";
import { hostExtras } from "./manage-data";

const EXTRAS = hostExtras(pluginReactNative, pluginUi);
const Chip = EXTRAS.ComposerModelChip;

export function BotChatModelMenu({ agent, disabled, host, theme }: PluginAgentModelMenuProps) {
  const c = theme.colors;
  const toast = useToast();
  const setChat = useRpc(botsSetChatRpc);
  const [open, setOpen] = useState(false);
  const [pick, setPick] = useState<MenuPick | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const live = liveChat(agent);
  const botId = agent.labels[BOT_LABEL];
  if (!live || !botId) return null;
  const value = pick ?? live.pick;
  const next = chatOfPick(value);
  const changed = pickChanged(live.run, value);
  const newChat = !!next && changed && engineChanges(live.run, next);

  const openMenu = () => {
    setPick(null);
    setError(null);
    setOpen(true);
  };

  const apply = async () => {
    if (!next) return;
    setBusy(true);
    setError(null);
    try {
      await setChat({ botId, chat: next });
      toast.show(newChat ? "A new chat starts on this engine. Memory carries over." : "Model changed", { variant: "success" });
      setOpen(false);
      setPick(null);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      {Chip ? (
        <Chip
          serverId={host.id}
          provider={agent.provider.split("/")[0]!}
          model={agent.model}
          thinkingOptionId={agent.thinkingOptionId}
          open={open}
          disabled={disabled}
          onPress={openMenu}
          testID="bots-chat-menu"
        />
      ) : (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Engine and model"
          testID="bots-chat-menu"
          disabled={disabled}
          onPress={openMenu}
          style={({ pressed }) => ({
            flexDirection: "row",
            alignItems: "center",
            flexShrink: 1,
            minWidth: 0,
            gap: 4,
            paddingHorizontal: 8,
            height: 28,
            borderRadius: 999,
            backgroundColor: pressed ? c.surface2 : "transparent",
            opacity: disabled ? 0.5 : 1,
          })}
        >
          <Icon name="Bot" size={16} color={c.foregroundMuted} />
          <Text numberOfLines={1} style={{ flexShrink: 1, fontSize: 16, color: c.foregroundMuted }}>
            {chipLabel(live.pick)}
          </Text>
        </Pressable>
      )}
      {open ? (
        <Modal title="Engine and model" open={open} onOpenChange={(o) => !o && setOpen(false)}>
          <Modal.Content contentContainerStyle={{ paddingHorizontal: 20, paddingTop: 8, paddingBottom: 24, gap: 0 }}>
            <View testID="bots-chat-menu-sheet" style={{ marginTop: 8 }}>
              <EngineModelMenu
                c={c}
                extras={EXTRAS}
                serverId={host.id}
                value={value}
                note={menuNote("chat", live.run, value)}
                onChange={setPick}
                testID="bots-chat-menu"
              />
            </View>
            {error ? <Text style={{ color: c.statusDanger, marginTop: 12, fontSize: 14 }}>{error}</Text> : null}
            <View style={{ flexDirection: "row", gap: 12, marginTop: 22 }}>
              <Pressable
                accessibilityRole="button"
                onPress={() => setOpen(false)}
                style={{ flex: 1, alignItems: "center", paddingVertical: 14, borderRadius: 999, backgroundColor: c.surface2 }}
              >
                <Text style={{ fontSize: 16, color: c.foreground }}>Cancel</Text>
              </Pressable>
              <Pressable
                accessibilityRole="button"
                testID="bots-chat-menu-apply"
                disabled={!changed || busy}
                onPress={() => void apply()}
                style={{ flex: 1, alignItems: "center", paddingVertical: 14, borderRadius: 999, backgroundColor: c.foreground, opacity: changed ? 1 : 0.35 }}
              >
                {busy ? (
                  <ActivityIndicator color={c.surface0} />
                ) : (
                  <Text style={{ fontSize: 16, fontWeight: "600", color: c.surface0 }}>{newChat ? "Start new chat" : "Apply"}</Text>
                )}
              </Pressable>
            </View>
          </Modal.Content>
        </Modal>
      ) : null}
    </>
  );
}
