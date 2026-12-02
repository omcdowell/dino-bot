import type { WorkspaceFileDragPayload } from "@/attachments/workspace-file-drag";

export interface DroppedFileItem {
  kind: "web-file";
  file: File;
}
export interface DroppedPathItem {
  kind: "desktop-path";
  path: string;
}
/** A file dropped on iOS: a copy in the app's temporary folder, made by the native drop target. */
export interface DroppedNativeFileItem {
  kind: "native-file";
  uri: string;
  fileName: string;
  mimeType: string;
  size: number;
}
export type DroppedItem = DroppedFileItem | DroppedPathItem | DroppedNativeFileItem;

/**
 * What a consumer (e.g. a composer) registers to receive drops on the surrounding FileDropZone.
 * Every dropped file, image or not, arrives raw through `onDroppedItems`; the consumer attaches
 * them the way it attaches picked files, so the zone holds no upload or persist path of its own.
 */
export interface FileDropSink {
  onDroppedItems: (items: DroppedItem[]) => void;
  onWorkspaceFile?: (payload: WorkspaceFileDragPayload) => void;
}
