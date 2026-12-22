import type { PluginTimelineItemProps, PluginTimelineRendererContribution } from "@getpaseo/plugin/client";
import { Text } from "react-native";
import { SYSTEM_LINE_KIND, SYSTEM_LINE_VERSION, SystemLineSchema, type SystemLine } from "../shared/system-line";

/** One plain muted line in a bot's chat, from the host (e.g. an import that is in). */
function Line({ item, theme }: PluginTimelineItemProps<SystemLine>) {
  return (
    <Text selectable style={{ color: theme.colors.foregroundMuted, fontSize: 13, textAlign: "center", marginVertical: 8 }}>
      {item.data.text}
    </Text>
  );
}

export const systemLineRenderer: PluginTimelineRendererContribution<typeof SystemLineSchema> = {
  kind: SYSTEM_LINE_KIND,
  version: SYSTEM_LINE_VERSION,
  schema: SystemLineSchema,
  Component: Line,
};
