import { forwardRef, useCallback, useState, type ComponentType } from "react";
import { Text, View, type LayoutChangeEvent, type PressableStateCallbackType } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { ComboboxTrigger } from "@/components/ui/combobox-trigger";
import { ComposerToolbarGlyph } from "@/composer/agent-controls/glyph";

interface ComposerModelChipViewProps {
  /** The provider's glyph; null draws none. */
  icon: ComponentType<{ size: number; color: string }> | null;
  glyphSize: number;
  modelLabel: string;
  thinkingLabel: string | null;
  /**
   * `always` (the composer's own chip): the thinking label never shrinks, the model name does.
   * `when-room`: on a row too narrow for both, the thinking label goes first, so the model name is
   * cut only when it alone does not fit.
   */
  thinkingFit?: "always" | "when-room";
  open: boolean;
  disabled: boolean;
  onPress: () => void;
  accessibilityLabel: string;
  testID: string;
}

const FIT_SLACK = 0.5;

/**
 * The compact composer's model chip: provider glyph, model name and the muted thinking level, as one
 * tap target (the phone composer's model and thinking control, CompactModelSheet). Plugins draw the
 * same chip through `ComposerModelChip` (@getpaseo/plugin/client/ui).
 */
export const ComposerModelChipView = forwardRef<View, ComposerModelChipViewProps>(
  function ComposerModelChipView(
    {
      icon: Icon,
      glyphSize,
      modelLabel,
      thinkingLabel,
      thinkingFit = "always",
      open,
      disabled,
      onPress,
      accessibilityLabel,
      testID,
    },
    ref,
  ) {
    const fit = useThinkingFit(
      thinkingFit === "when-room" ? `${modelLabel}\n${thinkingLabel}` : null,
    );
    const showThinking = Boolean(thinkingLabel) && fit.showThinking;
    const triggerStyle = useCallback(
      ({ hovered, pressed }: PressableStateCallbackType & { hovered?: boolean }) => [
        styles.trigger,
        hovered && styles.triggerHovered,
        (pressed || open) && styles.triggerPressed,
        disabled && styles.triggerDisabled,
      ],
      [disabled, open],
    );
    return (
      <ComboboxTrigger
        ref={ref}
        collapsable={false}
        disabled={disabled}
        onPress={onPress}
        style={triggerStyle}
        accessibilityRole="button"
        accessibilityLabel={accessibilityLabel}
        testID={testID}
        chevron={null}
      >
        {Icon ? (
          <ComposerToolbarGlyph size={glyphSize}>
            <Icon size={glyphSize} color={styles.providerIcon.color} />
          </ComposerToolbarGlyph>
        ) : null}
        <View style={styles.triggerLabels} onLayout={fit.onLabelsLayout}>
          <Text style={styles.triggerText} numberOfLines={1}>
            {modelLabel}
          </Text>
          {showThinking ? (
            <Text style={styles.triggerThinking} numberOfLines={1}>
              {thinkingLabel}
            </Text>
          ) : null}
          {thinkingFit === "when-room" ? (
            <View
              style={styles.measure}
              pointerEvents="none"
              accessibilityElementsHidden
              importantForAccessibility="no-hide-descendants"
            >
              <Text style={styles.triggerText} numberOfLines={1} onLayout={fit.onModelMeasure}>
                {modelLabel}
              </Text>
              {thinkingLabel ? (
                <Text
                  style={styles.triggerThinking}
                  numberOfLines={1}
                  onLayout={fit.onThinkingMeasure}
                >
                  {thinkingLabel}
                </Text>
              ) : null}
            </View>
          ) : null}
        </View>
      </ComboboxTrigger>
    );
  },
);

interface FitState {
  key: string | null;
  labels: number;
  model: number;
  thinking: number;
  /** The labels' width when they were found too narrow for both; null: both shown. */
  roomWhenHidden: number | null;
}

/**
 * Whether the thinking label fits beside the model name. Both are measured at their natural width
 * off screen; the labels' own width is the room the row gives them while both are drawn (they
 * shrink to it). Once hidden, the room seen then decides; a new label pair measures again.
 */
function useThinkingFit(key: string | null) {
  const [state, setState] = useState<FitState>({
    key,
    labels: 0,
    model: 0,
    thinking: 0,
    roomWhenHidden: null,
  });
  const current =
    state.key === key ? state : { key, labels: 0, model: 0, thinking: 0, roomWhenHidden: null };
  if (current !== state) setState(current);

  const update = useCallback((patch: Partial<FitState>) => {
    setState((prev) => {
      const next = { ...prev, ...patch };
      const gap = 4;
      const need = next.model + gap + next.thinking;
      if (next.roomWhenHidden === null) {
        if (
          next.labels > 0 &&
          next.model > 0 &&
          next.thinking > 0 &&
          next.labels + FIT_SLACK < need
        ) {
          next.roomWhenHidden = next.labels;
        }
      } else if (need <= next.roomWhenHidden + FIT_SLACK) {
        next.roomWhenHidden = null;
      }
      return next;
    });
  }, []);

  const width = (event: LayoutChangeEvent) => event.nativeEvent.layout.width;
  return {
    showThinking: key === null || current.roomWhenHidden === null,
    onLabelsLayout: useCallback(
      (event: LayoutChangeEvent) => {
        if (key !== null) update({ labels: width(event) });
      },
      [key, update],
    ),
    onModelMeasure: useCallback(
      (event: LayoutChangeEvent) => update({ model: width(event) }),
      [update],
    ),
    onThinkingMeasure: useCallback(
      (event: LayoutChangeEvent) => update({ thinking: width(event) }),
      [update],
    ),
  };
}

const styles = StyleSheet.create((theme) => ({
  trigger: {
    height: 28,
    minWidth: 0,
    flexShrink: 1,
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[1],
    paddingHorizontal: theme.spacing[2],
    borderRadius: theme.borderRadius["2xl"],
    backgroundColor: "transparent",
  },
  triggerHovered: {
    backgroundColor: theme.colors.surface2,
  },
  triggerPressed: {
    backgroundColor: theme.colors.surface0,
  },
  triggerDisabled: {
    opacity: 0.5,
  },
  triggerText: {
    minWidth: 0,
    flexShrink: 1,
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.base,
    fontWeight: theme.fontWeight.normal,
  },
  triggerLabels: {
    minWidth: 0,
    flexShrink: 1,
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[1],
  },
  triggerThinking: {
    flexShrink: 0,
    color: theme.colors.foregroundExtraMuted,
    fontSize: theme.fontSize.base,
    fontWeight: theme.fontWeight.normal,
  },
  providerIcon: {
    color: theme.colors.foregroundMuted,
  },
  // Off-screen copies of the labels at their natural width (wide enough for any model name).
  measure: {
    position: "absolute",
    left: 0,
    top: 0,
    width: 1000,
    flexDirection: "column",
    alignItems: "flex-start",
    opacity: 0,
  },
}));
