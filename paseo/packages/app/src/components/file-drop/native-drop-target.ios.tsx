import { useCallback, type ComponentType, type ReactNode } from "react";
import { View, type StyleProp, type ViewStyle } from "react-native";
import { requireNativeViewManager, requireOptionalNativeModule } from "expo-modules-core";
import type { DroppedNativeFileItem } from "./types";
import type { NativeDropTargetProps } from "./native-drop-target";

interface NativeEvent<T> {
  nativeEvent: T;
}

interface PaseoDropTargetViewProps {
  children: ReactNode;
  style?: StyleProp<ViewStyle>;
  enabled: boolean;
  onDragActiveChange: (event: NativeEvent<{ active: boolean }>) => void;
  onDropItems: (event: NativeEvent<{ items: DroppedNativeFileItem[] }>) => void;
}

// A shell built before the module existed has no view to mount: fall back to a plain container.
const PaseoDropTargetView: ComponentType<PaseoDropTargetViewProps> | null =
  requireOptionalNativeModule("PaseoDropTarget")
    ? requireNativeViewManager<PaseoDropTargetViewProps>("PaseoDropTarget")
    : null;

/** iOS: a UIDropInteraction over the children (modules/paseo-drop-target). */
export function NativeDropTarget({
  children,
  style,
  enabled,
  onDragActiveChange,
  onDropItems,
}: NativeDropTargetProps) {
  const handleActive = useCallback(
    (event: NativeEvent<{ active: boolean }>) => onDragActiveChange(event.nativeEvent.active),
    [onDragActiveChange],
  );
  const handleDrop = useCallback(
    (event: NativeEvent<{ items: DroppedNativeFileItem[] }>) =>
      onDropItems(event.nativeEvent.items.map((item) => ({ ...item, kind: "native-file" }))),
    [onDropItems],
  );
  if (!PaseoDropTargetView) return <View style={style}>{children}</View>;
  return (
    <PaseoDropTargetView
      style={style}
      enabled={enabled}
      onDragActiveChange={handleActive}
      onDropItems={handleDrop}
    >
      {children}
    </PaseoDropTargetView>
  );
}
