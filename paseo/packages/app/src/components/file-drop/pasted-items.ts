import type { DroppedItem } from "./types";

// A paste is a drop that arrives through the keyboard or the edit menu: every pasted file becomes
// the item a drop of that file would be, and the composer attaches it through its one attach path
// (the + button's images and uploads, with the same limits). Text is never an item: it pastes as
// text.

/**
 * A file the native paste input saved from the pasteboard (`@mattermost/react-native-paste-input`,
 * patched so each file keeps its name in its own folder under the app's temporary directory).
 */
export interface NativePastedFile {
  fileName: string;
  fileSize: number;
  type: string;
  uri: string;
}

export function nativePastedFilesToItems(files: readonly NativePastedFile[]): DroppedItem[] {
  return files
    .filter((file) => typeof file.uri === "string" && file.uri.length > 0)
    .map((file) => ({
      kind: "native-file",
      uri: file.uri,
      fileName: file.fileName,
      mimeType: file.type,
      size: file.fileSize,
    }));
}

/**
 * The native paste input's `onPaste(error, files)`. Its files arrive saved to disk; a file that
 * could not be saved comes with an error but does not stop the others from attaching. A paste
 * with no files is text, which the input pastes itself.
 */
export function handleNativePaste(
  error: string | null | undefined,
  files: readonly NativePastedFile[],
  owner: {
    onPasteFiles?: (items: DroppedItem[]) => void;
    onPasteError?: (message: string) => void;
  },
): void {
  const items = nativePastedFilesToItems(files);
  if (items.length > 0) owner.onPasteFiles?.(items);
  if (error) owner.onPasteError?.(error);
}

export interface ClipboardDataLike {
  items?: ArrayLike<{ kind?: string; getAsFile?: () => File | null }> | null;
  files?: ArrayLike<File> | null;
}

/** Every file of a browser paste (`ClipboardEvent.clipboardData`), images or not. */
export function clipboardDataToItems(
  clipboardData: ClipboardDataLike | null | undefined,
): DroppedItem[] {
  if (!clipboardData) return [];
  const files: File[] = [];
  for (const item of Array.from(clipboardData.items ?? [])) {
    if (item?.kind !== "file") continue;
    const file = item.getAsFile?.();
    if (file) files.push(file);
  }
  // Some browsers list copied files only in `files`.
  if (files.length === 0) files.push(...Array.from(clipboardData.files ?? []));
  return files.map((file) => ({ kind: "web-file", file }));
}

/**
 * The browser `paste` listener of an input that takes files. A paste with files hands them over
 * and stops the browser's own paste (which would insert the file name as text); a paste without
 * files is left alone, so text pastes as text.
 */
export function handleClipboardPaste(
  event: { clipboardData: ClipboardDataLike | null; preventDefault(): void },
  onPasteFiles: (items: DroppedItem[]) => void,
): void {
  const items = clipboardDataToItems(event.clipboardData);
  if (items.length === 0) return;
  event.preventDefault();
  onPasteFiles(items);
}
