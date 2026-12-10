import { randomUUID } from "node:crypto";
import { appendFile, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { basename, extname, join } from "node:path";

import { FileTransferOpcode, type FileTransferFrame } from "@getpaseo/protocol/binary-frames/index";
import { getErrorMessage } from "@getpaseo/protocol/error-utils";
import type { FileUploadRequest, FileUploadResponse } from "../messages.js";
import type { ImageUploadRef } from "@getpaseo/protocol/messages";

/** R11 kill switch: PASEO_UPLOAD_ACKS=0 drops acks, offset resume and the `uploadAcks` feature. */
export function uploadAcksEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.PASEO_UPLOAD_ACKS !== "0";
}

interface FileUploadStoreOptions {
  paseoHome: string;
  staleUploadTimeoutMs?: number;
}

interface PendingUpload {
  requestId: string;
  id: string;
  source: object;
  completed: boolean;
  finished(response: FileUploadResponse | null): void;
  /** R11: told the bytes held after the file begin and after every chunk (request `ack`). */
  acked?: (offset: number) => void;
  fileName: string;
  mimeType: string;
  size: number;
  path: string;
  receivedBytes: number;
  started: boolean;
  /** R11: the request's resumeKey; an unfinished upload is parked under it, not deleted. */
  resumeKey?: string;
  /** Continues bytes a previous attempt left (the file exists; do not truncate it). */
  resumed: boolean;
  failed: boolean;
  /** Another attempt with the same resumeKey took this upload's bytes over. */
  handedOver: boolean;
  staleTimeout: ReturnType<typeof setTimeout>;
  queue: Promise<void>;
  cleanup?: Promise<void>;
}

/** The bytes of an unfinished resumable upload whose socket went away (R11). */
interface ParkedUpload {
  id: string;
  path: string;
  fileName: string;
  mimeType: string;
  size: number;
  receivedBytes: number;
  timeout: ReturnType<typeof setTimeout>;
}

type ResumeState = Pick<ParkedUpload, "id" | "path" | "receivedBytes">;

export class FileUploadStore {
  private static readonly defaultStaleUploadTimeoutMs = 10 * 60 * 1000;

  private readonly paseoHome: string;
  private readonly staleUploadTimeoutMs: number;
  private readonly defaultSource = {};
  private readonly pending = new Map<object, Map<string, PendingUpload>>();
  /** R11: live uploads by resumeKey, so a retry on a new socket can take the bytes over. */
  private readonly live = new Map<string, PendingUpload>();
  private readonly parked = new Map<string, ParkedUpload>();

  constructor(options: FileUploadStoreOptions) {
    this.paseoHome = options.paseoHome;
    this.staleUploadTimeoutMs =
      options.staleUploadTimeoutMs ?? FileUploadStore.defaultStaleUploadTimeoutMs;
  }

  beginUpload(
    request: FileUploadRequest,
    source: object = this.defaultSource,
    finished: (response: FileUploadResponse | null) => void = () => {},
    acked?: (offset: number) => void,
  ): () => Promise<void> {
    const existingUpload = this.pending.get(source)?.get(request.requestId);
    if (existingUpload) void this.cancel(existingUpload).catch(() => {});
    const fileName = sanitizeFileName(request.fileName);
    const id = `upload_${randomUUID()}`;
    const uploadDir = join(this.paseoHome, "uploads", id);
    const resumeKey = request.ack && request.resumeKey ? request.resumeKey : undefined;
    const upload: PendingUpload = {
      requestId: request.requestId,
      id,
      source,
      completed: false,
      finished,
      ...(request.ack && acked ? { acked } : {}),
      fileName,
      mimeType: request.mimeType,
      size: request.size,
      path: join(uploadDir, fileName),
      receivedBytes: 0,
      started: false,
      ...(resumeKey ? { resumeKey } : {}),
      resumed: false,
      failed: false,
      handedOver: false,
      staleTimeout: this.createStaleUploadTimeout(source, request.requestId),
      queue: Promise.resolve(),
    };
    if (resumeKey) {
      upload.queue = this.adoptResumable(resumeKey, upload);
      this.live.set(resumeKey, upload);
    }
    const uploads = this.pending.get(source) ?? new Map<string, PendingUpload>();
    uploads.set(request.requestId, upload);
    this.pending.set(source, uploads);
    return () => this.cancel(upload);
  }

  async receiveFrame(
    frame: FileTransferFrame,
    source: object = this.defaultSource,
  ): Promise<FileUploadResponse | null> {
    const upload = this.pending.get(source)?.get(frame.requestId);
    if (!upload) {
      return null;
    }
    this.refreshStaleUploadTimeout(upload);

    const operation = upload.queue.then(() => this.applyFrame(upload, frame));
    void operation.then(
      (response) => {
        if (response) upload.finished(response);
        return undefined;
      },
      () => upload.finished(null),
    );
    upload.queue = operation.then(
      () => undefined,
      () => undefined,
    );
    return operation;
  }

  /** Bytes a previous attempt with this key left, if they fit this upload (R11). */
  private async takeResumable(key: string, upload: PendingUpload): Promise<ResumeState | null> {
    const previous = this.live.get(key);
    let state: ParkedUpload | ResumeState | null = null;
    let matches = false;
    if (previous && previous !== upload) {
      // The old socket has not been noticed dead yet (a half-open link): this attempt takes over.
      previous.handedOver = true;
      this.clearPendingUpload(previous);
      previous.finished(null);
      await previous.queue;
      if (previous.started && !previous.failed && !previous.completed) {
        state = previous;
        matches = sameFile(previous, upload);
      }
    } else {
      const parked = this.parked.get(key);
      if (parked) {
        this.parked.delete(key);
        clearTimeout(parked.timeout);
        state = parked;
        matches = sameFile(parked, upload);
      }
    }
    if (!state) return null;
    const onDisk = matches ? await stat(state.path).catch(() => null) : null;
    if (
      onDisk?.isFile() &&
      onDisk.size === state.receivedBytes &&
      state.receivedBytes <= upload.size
    ) {
      return { id: state.id, path: state.path, receivedBytes: state.receivedBytes };
    }
    await rm(join(this.paseoHome, "uploads", state.id), { recursive: true, force: true });
    return null;
  }

  private async applyFrame(
    upload: PendingUpload,
    frame: FileTransferFrame,
  ): Promise<FileUploadResponse | null> {
    if (this.pending.get(upload.source)?.get(upload.requestId) !== upload) {
      return null;
    }

    try {
      if (frame.opcode === FileTransferOpcode.FileBegin) {
        await this.startWriting(upload);
        upload.acked?.(upload.receivedBytes);
        return null;
      }
      if (frame.opcode === FileTransferOpcode.FileChunk) {
        await this.writeChunk(upload, frame.payload);
        upload.acked?.(upload.receivedBytes);
        return null;
      }
      return await this.completeUpload(upload);
    } catch (error) {
      await this.removeFailedUpload(upload);
      return buildUploadResponse(upload, getErrorMessage(error));
    }
  }

  private async startWriting(upload: PendingUpload): Promise<void> {
    if (upload.resumed) {
      upload.started = true;
      return;
    }
    await mkdir(join(this.paseoHome, "uploads", upload.id), { recursive: true });
    await writeFile(upload.path, new Uint8Array());
    upload.started = true;
  }

  private async writeChunk(upload: PendingUpload, bytes: Uint8Array): Promise<void> {
    if (!upload.started) {
      throw new Error("Upload chunks arrived before file begin.");
    }
    const nextReceivedBytes = upload.receivedBytes + bytes.byteLength;
    if (nextReceivedBytes > upload.size) {
      throw new Error(
        `Upload exceeded declared size: expected ${upload.size}, received ${nextReceivedBytes}.`,
      );
    }
    await appendFile(upload.path, bytes);
    upload.receivedBytes += bytes.byteLength;
  }

  private async completeUpload(upload: PendingUpload): Promise<FileUploadResponse> {
    this.clearPendingUpload(upload);
    if (upload.receivedBytes !== upload.size) {
      upload.failed = true;
      await this.removeUploadDirectory(upload);
      return buildUploadResponse(
        upload,
        `Upload size mismatch: expected ${upload.size}, received ${upload.receivedBytes}.`,
      );
    }
    upload.completed = true;
    return buildUploadResponse(upload, null);
  }

  private createStaleUploadTimeout(
    source: object,
    requestId: string,
  ): ReturnType<typeof setTimeout> {
    const timeout = setTimeout(() => {
      const upload = this.pending.get(source)?.get(requestId);
      if (upload) void this.cancel(upload).catch(() => {});
    }, this.staleUploadTimeoutMs);
    timeout.unref?.();
    return timeout;
  }

  private refreshStaleUploadTimeout(upload: PendingUpload): void {
    clearTimeout(upload.staleTimeout);
    upload.staleTimeout = this.createStaleUploadTimeout(upload.source, upload.requestId);
  }

  private cancel(upload: PendingUpload): Promise<void> {
    if (upload.cleanup) return upload.cleanup;
    this.clearPendingUpload(upload);
    upload.cleanup = upload.queue.then(() => this.cleanUpCancelled(upload));
    upload.finished(null);
    return upload.cleanup;
  }

  private async cleanUpCancelled(upload: PendingUpload): Promise<void> {
    if (upload.completed || upload.handedOver) return;
    // R11: keep a resumable upload's bytes for a retry (on a new socket) to continue from.
    if (upload.resumeKey && upload.started && !upload.failed) {
      this.park(upload, upload.resumeKey);
      return;
    }
    await this.removeUploadDirectory(upload);
  }

  /** R11: continues from the bytes an earlier attempt with the same key left (if any). */
  private async adoptResumable(key: string, upload: PendingUpload): Promise<void> {
    const state = await this.takeResumable(key, upload);
    if (!state) return;
    upload.id = state.id;
    upload.path = state.path;
    upload.receivedBytes = state.receivedBytes;
    upload.resumed = true;
  }

  private park(upload: PendingUpload, key: string): void {
    const earlier = this.parked.get(key);
    if (earlier) {
      clearTimeout(earlier.timeout);
      if (earlier.id !== upload.id) {
        void rm(join(this.paseoHome, "uploads", earlier.id), { recursive: true, force: true });
      }
    }
    const timeout = setTimeout(() => {
      if (this.parked.get(key)?.id !== upload.id) return;
      this.parked.delete(key);
      void rm(join(this.paseoHome, "uploads", upload.id), { recursive: true, force: true });
    }, this.staleUploadTimeoutMs);
    timeout.unref?.();
    this.parked.set(key, {
      id: upload.id,
      path: upload.path,
      fileName: upload.fileName,
      mimeType: upload.mimeType,
      size: upload.size,
      receivedBytes: upload.receivedBytes,
      timeout,
    });
  }

  private clearPendingUpload(upload: PendingUpload): void {
    clearTimeout(upload.staleTimeout);
    const uploads = this.pending.get(upload.source);
    if (uploads?.get(upload.requestId) === upload) uploads.delete(upload.requestId);
    if (uploads?.size === 0) this.pending.delete(upload.source);
    if (upload.resumeKey && this.live.get(upload.resumeKey) === upload) {
      this.live.delete(upload.resumeKey);
    }
  }

  private async removeFailedUpload(upload: PendingUpload): Promise<void> {
    upload.failed = true;
    this.clearPendingUpload(upload);
    await this.removeUploadDirectory(upload);
  }

  private async removeUploadDirectory(upload: PendingUpload): Promise<void> {
    await rm(join(this.paseoHome, "uploads", upload.id), { recursive: true, force: true });
  }
}

function sameFile(
  a: Pick<PendingUpload, "fileName" | "mimeType" | "size">,
  b: Pick<PendingUpload, "fileName" | "mimeType" | "size">,
): boolean {
  return a.fileName === b.fileName && a.mimeType === b.mimeType && a.size === b.size;
}

function buildUploadResponse(upload: PendingUpload, error: string | null): FileUploadResponse {
  return {
    type: "file.upload.response",
    payload: {
      requestId: upload.requestId,
      file: error
        ? null
        : {
            type: "uploaded_file",
            id: upload.id,
            fileName: upload.fileName,
            mimeType: upload.mimeType,
            size: upload.size,
            path: upload.path,
          },
      error,
    },
  };
}

// Most file systems cap a single file name at 255 bytes.
const MAX_FILE_NAME_BYTES = 255;

// Keeps the client's file name, replacing only what cannot appear in a single
// file name on Linux, macOS, or Windows.
export function sanitizeFileName(value: string): string {
  const name = basename(value)
    .replace(/[\p{Cc}\\/:*?"<>|]/gu, "_")
    .trim();
  return fitFileNameLength(name.length > 0 && name !== "." && name !== ".." ? name : "upload");
}

function fitFileNameLength(name: string): string {
  if (Buffer.byteLength(name) <= MAX_FILE_NAME_BYTES) return name;
  const extension = extname(name);
  const keptExtension = Buffer.byteLength(extension) < MAX_FILE_NAME_BYTES ? extension : "";
  let stem = "";
  for (const char of name.slice(0, name.length - keptExtension.length)) {
    if (Buffer.byteLength(stem + char + keptExtension) > MAX_FILE_NAME_BYTES) break;
    stem += char;
  }
  return stem + keptExtension;
}

const UPLOAD_ID = /^upload_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Same cap as a file upload from the app (50 MB). */
const MAX_IMAGE_UPLOAD_BYTES = 50 * 1024 * 1024;

/**
 * Photos the app sent ahead with file.upload (send_agent_message_request.imageUploads) as the
 * inline images the agent gets. Only reads `<paseoHome>/uploads/<upload id>/<file name>`: the id
 * must be one this store makes, and the name goes through the same sanitising as the upload.
 */
export async function readImageUploads(
  paseoHome: string,
  refs: readonly ImageUploadRef[] | undefined,
): Promise<Array<{ data: string; mimeType: string }>> {
  const images: Array<{ data: string; mimeType: string }> = [];
  for (const ref of refs ?? []) {
    if (!UPLOAD_ID.test(ref.id)) throw new Error(`Not an upload id: ${ref.id}`);
    if (!ref.mimeType.toLowerCase().startsWith("image/")) {
      throw new Error(`Not an image: ${ref.fileName} (${ref.mimeType})`);
    }
    const path = join(paseoHome, "uploads", ref.id, sanitizeFileName(ref.fileName));
    const info = await stat(path).catch(() => null);
    if (!info?.isFile())
      throw new Error(`Uploaded photo is no longer on the host: ${ref.fileName}`);
    if (info.size > MAX_IMAGE_UPLOAD_BYTES)
      throw new Error(`Uploaded photo is too large: ${ref.fileName}`);
    images.push({ data: (await readFile(path)).toString("base64"), mimeType: ref.mimeType });
  }
  return images;
}
