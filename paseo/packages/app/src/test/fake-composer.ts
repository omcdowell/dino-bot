import type { AttachmentMetadata } from "@/attachments/types";
import type { SelectedFile } from "@/attachments/selected-file";
import type { DroppedItem } from "@/components/file-drop/types";
import {
  attachPickedMedia,
  uploadFileAttachments,
  type AttachmentPersister,
  type ComposerSendClient,
} from "@/composer/actions";
import { droppedItemsToMedia } from "@/composer/attachments/drop";

/**
 * The composer's attach path for drops and pastes, minus React: droppedItemsToMedia ->
 * attachPickedMedia -> the real uploadFileAttachments against a fake host. Records what was
 * persisted as images and what was uploaded.
 */
export class FakeComposer {
  readonly images: AttachmentMetadata[] = [];
  readonly persisted: Array<{ source: string; mimeType: string; fileName: string | null }> = [];
  readonly uploads: Array<{ fileName: string; mimeType: string; size: number }> = [];
  readonly attached: string[] = [];

  readonly persister: Pick<
    AttachmentPersister,
    "persistFromBlob" | "persistFromFileUri" | "persistFromDataUrl"
  > = {
    persistFromBlob: async ({ mimeType, fileName }) => this.persist("blob", mimeType, fileName),
    persistFromFileUri: async ({ uri, mimeType, fileName }) =>
      this.persist(`uri:${uri}`, mimeType, fileName),
    persistFromDataUrl: async ({ mimeType, fileName }) =>
      this.persist("data_url", mimeType, fileName),
  };

  readonly client: ComposerSendClient = {
    sendAgentMessage: async () => undefined,
    uploadFile: async ({ fileName, mimeType, bytes }) => {
      this.uploads.push({ fileName, mimeType, size: bytes.byteLength });
      return {
        requestId: `req-${this.uploads.length}`,
        file: {
          type: "uploaded_file",
          id: `file-${this.uploads.length}`,
          fileName,
          mimeType,
          size: bytes.byteLength,
          path: `uploads/${fileName}`,
        },
        error: null,
      };
    },
  };

  private persist(source: string, mimeType: string, fileName: string | null): AttachmentMetadata {
    this.persisted.push({ source, mimeType, fileName });
    return {
      id: `img-${this.persisted.length}`,
      mimeType,
      storageType: "native-file",
      storageKey: `img-${this.persisted.length}`,
      fileName,
      byteSize: null,
      createdAt: 0,
    };
  }

  /** The composer's drop and paste handler, minus React. */
  async drop(items: DroppedItem[], runtime?: Parameters<typeof droppedItemsToMedia>[1]) {
    const media = await droppedItemsToMedia(items, runtime);
    await attachPickedMedia({
      ...media,
      persister: this.persister,
      addImages: (images) => this.images.push(...images),
      uploadFiles: async (files: SelectedFile[]) => {
        const uploaded = await uploadFileAttachments({ client: this.client, files });
        for (const { attachment } of uploaded) this.attached.push(attachment.fileName);
      },
    });
  }
}
