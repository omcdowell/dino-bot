import type { TextInputProps } from "react-native";
import type { DroppedItem } from "@/components/file-drop/types";

export interface EditingTextInputHandle {
  focus(): void;
  blur(): void;
  isFocused(): boolean;
  getText(): string;
  replaceText(text: string, selection?: { start: number; end: number }): void;
  /** Clear the editor and reset its intrinsic layout, preserving focus intent. */
  reset(): void;
  getNativeRef(): unknown;
}

export interface EditingTextInputProps extends Omit<
  TextInputProps,
  "defaultValue" | "onChangeText" | "value"
> {
  initialValue?: string;
  onChangeText?: (text: string) => void;
  /** Pasted files (images, videos, any file), as drop items. Pasted text still pastes as text. */
  onPasteFiles?: (items: DroppedItem[]) => void;
  /** Native only: the pasteboard held a file that could not be read or saved. */
  onPasteError?: (message: string) => void;
  variant?: "default" | "bottom-sheet";
}
