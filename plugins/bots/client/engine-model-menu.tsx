/**
 * A bot's one engine / model / thinking menu (MU1), from the engine menu descriptor (shared/engine-menu.ts): engine
 * chips, then the app's own model picker (models + thinking) for the picked engine's provider, then one line saying what
 * a save does. The New and Edit bot sheets show it, and so does the chat's model menu in the composer
 * (client/chat-model-menu.tsx), so the two never differ.
 */
import type { PluginTheme } from "@getpaseo/plugin";
import { Pressable, Text, View } from "react-native";
import { ENGINE_MENU, type MenuPick } from "../shared/engine-menu";
import type { HostExtras } from "./manage-data";
import { accentFill, accentOn } from "./accent";

type Colors = PluginTheme["colors"];

export function EngineModelMenu({
  c,
  extras,
  serverId,
  value,
  note,
  onChange,
  testID = "bots-sheet",
}: {
  c: Colors;
  extras: Pick<HostExtras, "ModelPickerField">;
  serverId: string;
  value: MenuPick;
  /** The line under the menu (shared/engine-menu.ts menuNote). */
  note: string | null;
  onChange(next: MenuPick): void;
  /** Prefix of the test ids (`<prefix>-engines`, `<prefix>-engine-<provider>`, `<prefix>-model-picker`). */
  testID?: string;
}) {
  const Picker = extras.ModelPickerField;
  if (!Picker) return null;
  return (
    <>
      <View testID={`${testID}-engines`} style={{ flexDirection: "row", flexWrap: "wrap", gap: 8, marginBottom: 8 }}>
        {ENGINE_MENU.map((e) => {
          const on = e.provider === value.provider;
          return (
            <Pressable
              key={e.provider}
              accessibilityRole="button"
              accessibilityState={{ selected: on }}
              testID={`${testID}-engine-${e.provider}`}
              onPress={() => {
                if (!on) onChange({ provider: e.provider, model: null });
              }}
              style={{
                paddingHorizontal: 14,
                paddingVertical: 8,
                borderRadius: 999,
                borderWidth: 1,
                borderColor: on ? accentFill(c) : c.border,
                backgroundColor: on ? accentFill(c) : c.surface2,
              }}
            >
              <Text style={{ fontSize: 15, fontWeight: on ? "600" : "400", color: on ? accentOn(c) : c.foreground }}>{e.label}</Text>
            </Pressable>
          );
        })}
      </View>
      <View style={{ backgroundColor: c.surface2, borderWidth: 1, borderColor: c.border, borderRadius: 14, paddingHorizontal: 12, paddingVertical: 6 }}>
        <Picker
          key={value.provider}
          serverId={serverId}
          provider={value.provider}
          modelId={value.model?.modelId ?? ""}
          thinkingId={value.model?.thinkingId ?? null}
          thinkingLabel="Thinking"
          testID={`${testID}-model-picker`}
          onChange={(next) => onChange({ provider: value.provider, model: next })}
        />
      </View>
      {note ? (
        <Text testID={`${testID}-chat-note`} style={{ marginTop: 8, fontSize: 13, color: c.foregroundMuted }}>
          {note}
        </Text>
      ) : null}
    </>
  );
}
