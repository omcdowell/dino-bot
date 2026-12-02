import { describe, expect, it } from "vitest";
import type { AttachmentMetadata } from "@/attachments/types";
import type { SelectedFile } from "@/attachments/selected-file";
import type { DroppedItem, FileDropSink } from "@/components/file-drop/types";
import { deliverDrop } from "@/components/file-drop/deliver-drop";
import {
  attachPickedMedia,
  uploadFileAttachments,
  type AttachmentPersister,
  type ComposerSendClient,
} from "@/composer/actions";
import { VIDEO_MAX_BYTES } from "@/hooks/media-attachment-picker";
import { droppedItemsToMedia } from "./drop";

// A drop must attach exactly what the + button would: images persisted and added as images, videos
// and other files uploaded under the same caps, through the same composer functions. These tests
// run a drop the way the composer does: droppedItemsToMedia -> attachPickedMedia -> the real
// uploadFileAttachments against a fake host.

class FakeComposer {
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

  /** The composer's drop handler, minus React. */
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

const noDesktop = {
  readDesktopFileBytes: async (path: string): Promise<Uint8Array> => {
    throw new Error(`Unexpected desktop read: ${path}`);
  },
};

describe("dropping onto the composer", () => {
  it("attaches dropped browser images as images and other files as uploads, in one drop", async () => {
    const composer = new FakeComposer();
    await composer.drop([
      {
        kind: "web-file",
        file: new File([new Uint8Array([1])], "shot.png", { type: "image/png" }),
      },
      { kind: "web-file", file: new File(["{}"], "config.json", { type: "application/json" }) },
      {
        kind: "web-file",
        file: new File([new Uint8Array(3)], "clip.mp4", { type: "video/mp4" }),
      },
    ]);

    expect(composer.persisted).toEqual([
      { source: "blob", mimeType: "image/png", fileName: "shot.png" },
    ]);
    expect(composer.images).toHaveLength(1);
    expect(composer.uploads).toEqual([
      { fileName: "config.json", mimeType: "application/json", size: 2 },
      { fileName: "clip.mp4", mimeType: "video/mp4", size: 3 },
    ]);
    expect(composer.attached).toEqual(["config.json", "clip.mp4"]);
  });

  it("attaches iOS drops from their temporary copies, reading each file only to upload it", async () => {
    const composer = new FakeComposer();
    const reads: string[] = [];
    await composer.drop(
      [
        {
          kind: "native-file",
          uri: "file:///tmp/paseo-drops/a/0/IMG_1.jpeg",
          fileName: "IMG_1.jpeg",
          mimeType: "image/jpeg",
          size: 10,
        },
        {
          kind: "native-file",
          uri: "file:///tmp/paseo-drops/a/1/trip.mov",
          fileName: "trip.mov",
          mimeType: "video/quicktime",
          size: 4,
        },
        {
          kind: "native-file",
          uri: "file:///tmp/paseo-drops/a/2/notes.pdf",
          fileName: "notes.pdf",
          mimeType: "application/pdf",
          size: 2,
        },
      ],
      {
        ...noDesktop,
        readUriBytes: async (uri) => {
          reads.push(uri);
          return new Uint8Array(uri.endsWith(".mov") ? 4 : 2);
        },
      },
    );

    // The image goes the photo picker's way: persisted from its file URI, never read as an upload.
    expect(composer.persisted).toEqual([
      {
        source: "uri:file:///tmp/paseo-drops/a/0/IMG_1.jpeg",
        mimeType: "image/jpeg",
        fileName: "IMG_1.jpeg",
      },
    ]);
    expect(composer.uploads.map(({ fileName, mimeType }) => ({ fileName, mimeType }))).toEqual([
      { fileName: "trip.mov", mimeType: "video/quicktime" },
      { fileName: "notes.pdf", mimeType: "application/pdf" },
    ]);
    expect(reads).toEqual([
      "file:///tmp/paseo-drops/a/1/trip.mov",
      "file:///tmp/paseo-drops/a/2/notes.pdf",
    ]);
  });

  it("refuses an oversized dropped video under the + button's cap, before reading it", async () => {
    const composer = new FakeComposer();
    const reads: string[] = [];
    await expect(
      composer.drop(
        [
          {
            kind: "native-file",
            uri: "file:///tmp/paseo-drops/b/0/long.mov",
            fileName: "long.mov",
            mimeType: "video/quicktime",
            size: VIDEO_MAX_BYTES + 1,
          },
        ],
        {
          ...noDesktop,
          readUriBytes: async (uri) => {
            reads.push(uri);
            return new Uint8Array(1);
          },
        },
      ),
    ).rejects.toThrow(/200 MB/);
    expect(reads).toEqual([]);
    expect(composer.uploads).toEqual([]);
  });

  it("reads desktop paths lazily: images persisted from the path, other files uploaded", async () => {
    const composer = new FakeComposer();
    const reads: string[] = [];
    await composer.drop(
      [
        { kind: "desktop-path", path: "C:\\work\\screen.png" },
        { kind: "desktop-path", path: "/work/notes/readme.txt" },
      ],
      {
        readDesktopFileBytes: async (path) => {
          reads.push(path);
          return new Uint8Array([4, 5]);
        },
        readUriBytes: async (uri) => {
          throw new Error(`Unexpected uri read: ${uri}`);
        },
      },
    );

    expect(composer.persisted).toEqual([
      { source: "uri:C:\\work\\screen.png", mimeType: "image/png", fileName: "screen.png" },
    ]);
    expect(composer.uploads).toEqual([
      { fileName: "readme.txt", mimeType: "application/octet-stream", size: 2 },
    ]);
    expect(reads).toEqual(["/work/notes/readme.txt"]);
  });
});

describe("deliverDrop", () => {
  function sink() {
    const received: DroppedItem[][] = [];
    const value: FileDropSink = { onDroppedItems: (items) => received.push(items) };
    return { value, received };
  }
  const item: DroppedItem = {
    kind: "native-file",
    uri: "file:///tmp/x.pdf",
    fileName: "x.pdf",
    mimeType: "application/pdf",
    size: 1,
  };

  it("hands every item of a drop to the sink at once", () => {
    const target = sink();
    expect(deliverDrop({ items: [item, item], sink: target.value, blocked: false })).toBe(true);
    expect(target.received).toEqual([[item, item]]);
  });

  it("refuses a drop while the zone is blocked, with no sink, or with nothing in it", () => {
    const target = sink();
    expect(deliverDrop({ items: [item], sink: target.value, blocked: true })).toBe(false);
    expect(deliverDrop({ items: [item], sink: null, blocked: false })).toBe(false);
    expect(deliverDrop({ items: [], sink: target.value, blocked: false })).toBe(false);
    expect(target.received).toEqual([]);
  });
});
