import type { PluginOpenScreenInput, PluginTimelineItemProps, PluginTimelineRendererContribution } from "@getpaseo/plugin/client";
import { useState } from "react";
import { Pressable, Text, View } from "react-native";
import { ROOM_CARD_KIND, ROOM_CARD_VERSION, RoomCardSchema, type RoomCardData } from "./room-card-data";
import { GROUP_SCREEN_ID } from "./group-nav";
import { partyLabel } from "./dms-format";
import { accentText } from "./accent";

export { roomCardTransformer } from "./room-card-data";

const COLLAPSED_LINES = 12;

/** GD1 S3: a group message in a bot's main chat, as a card with a link to the group: the message shows, the catch-up it came with folds. */
export function makeRoomCardRenderer(nav: { openScreen(input: PluginOpenScreenInput): void }): PluginTimelineRendererContribution<typeof RoomCardSchema> {
  function RoomCard({ item, theme, layout }: PluginTimelineItemProps<RoomCardData>) {
    const c = theme.colors;
    const m = item.data;
    const [expanded, setExpanded] = useState(false);
    const [showEarlier, setShowEarlier] = useState(false);
    const long = m.body.split("\n").length > COLLAPSED_LINES || m.body.length > 1200;
    const earlierCount = m.earlier ? m.earlier.split("\n").filter((l) => /^\S/.test(l)).length : 0;
    const fromBot = m.from !== "user";
    const name = m.groupName ?? m.groupId;
    const openGroup = () => nav.openScreen({ screenId: GROUP_SCREEN_ID, params: { groupId: m.groupId, name } });
    return (
      <View
        style={{
          marginVertical: 6,
          marginHorizontal: layout.compact ? 0 : 4,
          borderRadius: 10,
          borderWidth: 1,
          borderColor: c.border,
          borderLeftWidth: 4,
          borderLeftColor: accentText(c),
          backgroundColor: c.surface1,
          padding: 12,
        }}
      >
        <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap" }}>
          <Text style={{ color: c.foreground, fontWeight: "700", marginRight: 8 }}>
            {name} · from {partyLabel(m.from)}
          </Text>
          {fromBot ? <Text style={{ color: c.foregroundMuted, fontSize: 12, flexShrink: 1 }}>hop {m.hop}</Text> : null}
          <View style={{ flex: 1 }} />
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={`Open the group ${name}`}
            onPress={openGroup}
            style={({ pressed }) => ({ paddingVertical: 2, paddingHorizontal: 6, opacity: pressed ? 0.6 : 1 })}
          >
            <Text style={{ color: accentText(c), fontSize: 12, fontWeight: "600" }}>Group</Text>
          </Pressable>
        </View>
        {m.note ? (
          <Text selectable style={{ color: c.foregroundMuted, fontSize: 12, fontStyle: "italic", marginTop: 6 }}>
            {m.note}
          </Text>
        ) : null}
        {m.earlier ? (
          <Pressable accessibilityRole="button" onPress={() => setShowEarlier((v) => !v)} style={{ marginTop: 6 }}>
            <Text style={{ color: accentText(c), fontSize: 12 }}>
              {showEarlier ? "Hide earlier" : `Show earlier (${earlierCount} line${earlierCount === 1 ? "" : "s"} it was given)`}
            </Text>
          </Pressable>
        ) : null}
        {m.earlier && showEarlier ? (
          <Text selectable style={{ color: c.foregroundMuted, marginTop: 6, lineHeight: 18, fontSize: 13 }}>
            {m.earlier}
          </Text>
        ) : null}
        {m.body ? (
          <Text selectable numberOfLines={long && !expanded ? COLLAPSED_LINES : undefined} style={{ color: c.foreground, marginTop: 8, lineHeight: 20 }}>
            {m.body}
          </Text>
        ) : null}
        {long ? (
          <Pressable accessibilityRole="button" onPress={() => setExpanded((v) => !v)} style={{ marginTop: 6 }}>
            <Text style={{ color: accentText(c), fontSize: 12 }}>{expanded ? "Show less" : "Show all"}</Text>
          </Pressable>
        ) : null}
        <Text selectable style={{ color: c.foregroundMuted, fontSize: 11, marginTop: 6 }}>
          {m.msgId}
          {m.re ? ` · re ${m.re}` : ""}
        </Text>
      </View>
    );
  }
  return { kind: ROOM_CARD_KIND, version: ROOM_CARD_VERSION, schema: RoomCardSchema, Component: RoomCard };
}
