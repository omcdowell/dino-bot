import type { ReactNode } from "react";
import { View, type StyleProp, type ViewStyle } from "react-native";
import type { DroppedNativeFileItem } from "./types";

export interface NativeDropTargetProps {
  children: ReactNode;
  style?: StyleProp<ViewStyle>;
  enabled: boolean;
  onDragActiveChange: (active: boolean) => void;
  onDropItems: (items: DroppedNativeFileItem[]) => void;
}

/** Android has no drop target yet: a plain container. iOS: `native-drop-target.ios.tsx`. */
export function NativeDropTarget({ children, style }: NativeDropTargetProps) {
  return <View style={style}>{children}</View>;
}
