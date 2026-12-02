import {
  getMimeTypeFromPath,
  isRasterImageFile,
  isRasterImagePath,
} from "@/attachments/file-types";
import { readDesktopFileBytes, type SelectedFile } from "@/attachments/selected-file";
import type { DroppedItem } from "@/components/file-drop/types";
import {
  normalizePickedImageAssets,
  type ExpoImagePickerAssetLike,
  type PickedImageAttachmentInput,
} from "@/hooks/image-attachment-picker";
import { isVideoMimeType, videoAssetToSelectedFile } from "@/hooks/media-attachment-picker";

/** The two kinds the + button attaches: images sent as images, everything else uploaded. */
export interface DroppedMedia {
  images: PickedImageAttachmentInput[];
  files: SelectedFile[];
}

interface DroppedAttachmentsRuntime {
  readDesktopFileBytes(path: string): Promise<Uint8Array>;
  /** Native drops arrive as copies in the app's temporary folder. */
  readUriBytes(uri: string): Promise<Uint8Array>;
}

async function readNativeUriBytes(uri: string): Promise<Uint8Array> {
  const { File } = await import("expo-file-system");
  return await new File(uri).bytes();
}

const defaultRuntime: DroppedAttachmentsRuntime = {
  readDesktopFileBytes,
  readUriBytes: readNativeUriBytes,
};

function fileNameFromPath(path: string): string {
  const segments = path.split(/[/\\]/);
  for (let index = segments.length - 1; index >= 0; index -= 1) {
    const segment = segments[index];
    if (segment) {
      return segment;
    }
  }
  return path;
}

/** A dropped item seen the way the + button's pickers see a picked asset. */
interface DroppedAsset {
  asset: ExpoImagePickerAssetLike & { fileSize?: number | null };
  isImage: boolean;
  readBytes: () => Promise<Uint8Array>;
}

function toDroppedAsset(item: DroppedItem, runtime: DroppedAttachmentsRuntime): DroppedAsset {
  if (item.kind === "web-file") {
    const file = item.file;
    return {
      asset: {
        uri: file.name,
        file,
        fileName: file.name,
        mimeType: file.type || getMimeTypeFromPath(file.name),
        fileSize: file.size,
      },
      isImage: isRasterImageFile(file),
      readBytes: async () => new Uint8Array(await file.arrayBuffer()),
    };
  }
  if (item.kind === "native-file") {
    return {
      asset: {
        uri: item.uri,
        fileName: item.fileName,
        mimeType: item.mimeType || getMimeTypeFromPath(item.fileName),
        fileSize: item.size,
      },
      isImage: isRasterImagePath(item.fileName),
      readBytes: () => runtime.readUriBytes(item.uri),
    };
  }
  const path = item.path;
  return {
    asset: { uri: path, fileName: fileNameFromPath(path), mimeType: getMimeTypeFromPath(path) },
    isImage: isRasterImagePath(path),
    readBytes: () => runtime.readDesktopFileBytes(path),
  };
}

/**
 * Turns a drop into what the + button's pickers return: raster images to send as images (through
 * the photo picker's normalizer), videos and every other file to upload (with the size known up
 * front, so the composer's caps refuse an oversized file before it is read). The composer then
 * attaches both exactly as it does a pick; there is no drop-only upload or persist path.
 */
export async function droppedItemsToMedia(
  items: readonly DroppedItem[],
  runtime: DroppedAttachmentsRuntime = defaultRuntime,
): Promise<DroppedMedia> {
  const imageAssets: ExpoImagePickerAssetLike[] = [];
  const files: SelectedFile[] = [];
  for (const item of items) {
    const { asset, isImage, readBytes } = toDroppedAsset(item, runtime);
    if (isImage) {
      imageAssets.push(asset);
      continue;
    }
    const mimeType = asset.mimeType ?? "application/octet-stream";
    if (isVideoMimeType(mimeType)) {
      files.push(videoAssetToSelectedFile({ ...asset, mimeType, type: "video" }, readBytes));
      continue;
    }
    const size = asset.fileSize;
    files.push({
      fileName: asset.fileName ?? fileNameFromPath(asset.uri),
      mimeType,
      ...(typeof size === "number" && size > 0 ? { size } : {}),
      readBytes,
    });
  }
  return { images: await normalizePickedImageAssets(imageAssets), files };
}
