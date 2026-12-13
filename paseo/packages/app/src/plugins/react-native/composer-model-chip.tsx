import { useMemo } from "react";
import { useTranslation } from "react-i18next";
import { View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import type { ComposerModelChipProps } from "@getpaseo/plugin/client/ui";
import { ThinkingIcon } from "@/agent-controls/icons";
import { ModelSelectorChip } from "@/components/combined-model-selector";
import { useProviderIcon } from "@/components/provider-icons";
import { AgentControlTrigger } from "@/composer/agent-controls/control";
import { resolveComposerToolbarGlyphSize } from "@/composer/agent-controls/layout";
import { ComposerControlLayoutProvider } from "@/composer/agent-controls/layout-context";
import { ComposerModelChipView } from "@/composer/agent-controls/model-chip";
import { useIsCompactFormFactor } from "@/constants/layout";
import { isNative } from "@/constants/platform";
import { useProvidersSnapshot } from "@/hooks/use-providers-snapshot";
import { resolveComposerChipLabels } from "@/plugins/composer-model-chip/labels";

/**
 * The composer's own model and thinking chips, for a plugin's model menu (`addAgentModelMenu`): the
 * plugin opens its menu on a tap, the app draws the chips and names the model and thinking level
 * from its catalogue. Compact layouts get the phone chip (glyph, model, muted thinking level; the
 * thinking level goes first when the row is too narrow); wider ones the model chip and the thinking
 * chip, as the composer draws them for any agent.
 */
export function ComposerModelChip({
  serverId,
  provider,
  model,
  thinkingOptionId,
  onPress,
  open = false,
  disabled = false,
  testID = "composer-model-chip",
}: ComposerModelChipProps) {
  const { t } = useTranslation();
  const compact = useIsCompactFormFactor();
  const snapshot = useProvidersSnapshot(serverId);
  const models = useMemo(
    () => snapshot.entries?.find((entry) => entry.provider === provider)?.models ?? null,
    [provider, snapshot.entries],
  );
  const labels = useMemo(
    () => resolveComposerChipLabels({ models, model, thinkingOptionId }),
    [model, models, thinkingOptionId],
  );
  const Icon = useProviderIcon(provider, serverId);
  const glyphSize = resolveComposerToolbarGlyphSize(isNative ? "native" : "web");
  const layout = useMemo(
    () => ({
      glyphSize,
      presentation: {
        showCarets: true,
        showThinkingLabel: true,
        showModeLabel: true,
        aggregateFeatures: false,
      },
    }),
    [glyphSize],
  );
  const modelLabel = labels.model ?? t("modelSelector.defaultModel");
  const accessibilityLabel = t("modelSelector.selectedModel", {
    model: labels.thinking ? `${modelLabel}, ${labels.thinking}` : modelLabel,
  });

  if (compact) {
    return (
      <ComposerModelChipView
        icon={provider.trim() ? Icon : null}
        glyphSize={glyphSize}
        modelLabel={modelLabel}
        thinkingLabel={labels.thinking}
        thinkingFit="when-room"
        open={open}
        disabled={disabled}
        onPress={onPress}
        accessibilityLabel={accessibilityLabel}
        testID={testID}
      />
    );
  }
  return (
    <ComposerControlLayoutProvider value={layout}>
      <View style={styles.row}>
        <ModelSelectorChip
          provider={provider}
          serverId={serverId}
          label={modelLabel}
          glyphSize={glyphSize}
          showCaret
          open={open}
          disabled={disabled}
          onPress={onPress}
          accessibilityLabel={accessibilityLabel}
          testID={testID}
        />
        {labels.thinking ? (
          <AgentControlTrigger
            icon={ThinkingIcon}
            surface="toolbar"
            label={t("agentControls.thinking.title")}
            value={labels.thinking}
            showCaret
            open={open}
            disabled={disabled}
            onPress={onPress}
            accessibilityLabel={t("agentControls.thinking.selectWithValue", {
              value: labels.thinking,
            })}
            testID={`${testID}-thinking`}
          />
        ) : null}
      </View>
    </ComposerControlLayoutProvider>
  );
}

const styles = StyleSheet.create((theme) => ({
  row: {
    minWidth: 0,
    flexShrink: 1,
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[1],
  },
}));
