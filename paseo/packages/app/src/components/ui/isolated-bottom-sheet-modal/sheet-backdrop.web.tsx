import {
  BottomSheetBackdrop,
  useBottomSheetModal,
  type BottomSheetBackdropProps,
} from "@gorhom/bottom-sheet";
import { useRef } from "react";
import { useTranslation } from "react-i18next";
import { Pressable, StyleSheet, View } from "react-native";
import { runOnJS, useAnimatedReaction } from "react-native-reanimated";
import { type BackdropPressGate, createBackdropPressGate } from "./backdrop-press-gate";

export function SheetBackdrop(props: BottomSheetBackdropProps & { opacity?: number }) {
  const { dismiss } = useBottomSheetModal();
  const { t } = useTranslation();
  const { animatedIndex } = props;
  const dismissRef = useRef(dismiss);
  dismissRef.current = dismiss;
  // A press that lands before the sheet starts to present waits for it (backdrop-press-gate.ts:
  // gorhom drops a close that arrives before the sheet's first layout).
  const gateRef = useRef<BackdropPressGate | null>(null);
  gateRef.current ??= createBackdropPressGate({ dismiss: () => dismissRef.current() });
  const gate = gateRef.current;
  useAnimatedReaction(
    () => animatedIndex.value > -1,
    (presenting, previous) => {
      if (presenting !== previous) runOnJS(gate.handlePresentingChange)(presenting);
    },
    [gate],
  );

  return (
    <View style={StyleSheet.absoluteFill}>
      <BottomSheetBackdrop
        {...props}
        appearsOnIndex={0}
        disappearsOnIndex={-1}
        pressBehavior="none"
        accessible={false}
        accessibilityRole={null}
        accessibilityLabel={null}
      />
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={t("common.bottomSheetBackdrop")}
        // The provider owns presentation order, including when a lower backdrop remounts.
        // Keep this target until the portal unmounts: animation must not expose the sheet below.
        onPress={gate.press}
        style={StyleSheet.absoluteFill}
      />
    </View>
  );
}
