import { existsSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  decodeFileTransferFrame,
  encodeFileTransferFrame,
  FileTransferOpcode,
  type FileTransferFrame,
} from "@getpaseo/protocol/binary-frames/index";
import { FileUploadStore, readImageUploads, uploadAcksEnabled } from "./index.js";

const tempDirs: string[] = [];

describe("file uploads", () => {
  afterEach(() => {
    vi.useRealTimers();
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("stores chunked upload bytes and returns an uploaded-file attachment", async () => {
    const paseoHome = makePaseoHome();
    const uploads = new FileUploadStore({ paseoHome });

    uploads.beginUpload({
      type: "file.upload.request",
      fileName: "notes.txt",
      mimeType: "text/plain",
      size: 11,
      modifiedAt: "2026-05-02T00:00:00.000Z",
      requestId: "req-upload",
    });
    await expect(uploads.receiveFrame(uploadBegins("req-upload"))).resolves.toBeNull();
    await expect(uploads.receiveFrame(uploadChunk("req-upload", "hello"))).resolves.toBeNull();
    await expect(uploads.receiveFrame(uploadChunk("req-upload", " world"))).resolves.toBeNull();

    const path = uploadedPath(paseoHome, "notes.txt");
    await expect(uploads.receiveFrame(uploadEnds("req-upload"))).resolves.toEqual({
      type: "file.upload.response",
      payload: {
        requestId: "req-upload",
        file: {
          type: "uploaded_file",
          id: expect.any(String),
          fileName: "notes.txt",
          mimeType: "text/plain",
          size: 11,
          path,
        },
        error: null,
      },
    });
    expect(readFileSync(path, "utf8")).toBe("hello world");
  });

  it("keeps the original file name for non-ASCII and punctuated names", async () => {
    const uploads = new FileUploadStore({ paseoHome: makePaseoHome() });

    for (const fileName of [
      "2026年9月绩效计划表.xlsx",
      "테스트 파일 (1).xlsx",
      "résumé [final] & notes, v2.pdf",
      "cafe\u0301 हिंदी.txt",
    ]) {
      const file = await uploadNamed(uploads, fileName);
      expect(file?.fileName).toBe(fileName);
      expect(basename(file!.path)).toBe(fileName);
      expect(readFileSync(file!.path, "utf8")).toBe("hello world");
    }
  });

  it("replaces path separators, control characters, and characters Windows rejects", async () => {
    const uploads = new FileUploadStore({ paseoHome: makePaseoHome() });

    await expect(uploadNamed(uploads, "../../etc/passwd")).resolves.toMatchObject({
      fileName: "passwd",
    });
    const backslashed = await uploadNamed(uploads, "dir\\name.txt");
    expect(backslashed?.fileName).not.toContain("\\");
    expect(backslashed?.fileName).toMatch(/name\.txt$/);
    await expect(uploadNamed(uploads, 'a<b>:"c|?*.txt')).resolves.toMatchObject({
      fileName: "a_b___c___.txt",
    });
    await expect(uploadNamed(uploads, "line\nbreak.txt")).resolves.toMatchObject({
      fileName: "line_break.txt",
    });
  });

  it("shortens a long non-ASCII name to the file system limit and keeps its extension", async () => {
    const uploads = new FileUploadStore({ paseoHome: makePaseoHome() });

    const file = await uploadNamed(uploads, `${"绩".repeat(100)}.xlsx`);

    expect(file?.fileName).toBe(`${"绩".repeat(83)}.xlsx`);
    expect(Buffer.byteLength(file!.fileName)).toBeLessThanOrEqual(255);
    expect(readFileSync(file!.path, "utf8")).toBe("hello world");
  });

  it("rejects chunks beyond the declared size and removes the partial file", async () => {
    const paseoHome = makePaseoHome();
    const uploads = new FileUploadStore({ paseoHome });

    uploads.beginUpload({
      type: "file.upload.request",
      fileName: "notes.txt",
      mimeType: "text/plain",
      size: 5,
      modifiedAt: "2026-05-02T00:00:00.000Z",
      requestId: "req-overflow",
    });
    await expect(uploads.receiveFrame(uploadBegins("req-overflow"))).resolves.toBeNull();

    const path = uploadedPath(paseoHome, "notes.txt");
    const uploadDir = dirname(path);
    await expect(uploads.receiveFrame(uploadChunk("req-overflow", "hello!"))).resolves.toEqual({
      type: "file.upload.response",
      payload: {
        requestId: "req-overflow",
        file: null,
        error: "Upload exceeded declared size: expected 5, received 6.",
      },
    });
    expect(existsSync(path)).toBe(false);
    expect(existsSync(uploadDir)).toBe(false);
  });

  it("preserves chunk order when frames arrive before earlier disk writes finish", async () => {
    const paseoHome = makePaseoHome();
    const uploads = new FileUploadStore({ paseoHome });

    uploads.beginUpload({
      type: "file.upload.request",
      fileName: "notes.txt",
      mimeType: "text/plain",
      size: 11,
      modifiedAt: "2026-05-02T00:00:00.000Z",
      requestId: "req-queued",
    });

    const results = await Promise.all([
      uploads.receiveFrame(uploadBegins("req-queued")),
      uploads.receiveFrame(uploadChunk("req-queued", "hello")),
      uploads.receiveFrame(uploadChunk("req-queued", " world")),
      uploads.receiveFrame(uploadEnds("req-queued")),
    ]);

    expect(results.slice(0, 3)).toEqual([null, null, null]);
    expect(results[3]?.payload.error).toBeNull();
    expect(readFileSync(uploadedPath(paseoHome, "notes.txt"), "utf8")).toBe("hello world");
  });

  it("replaces duplicate upload starts without letting the old stale timeout evict the replacement", async () => {
    vi.useFakeTimers();

    const paseoHome = makePaseoHome();
    const uploads = new FileUploadStore({ paseoHome, staleUploadTimeoutMs: 50 });

    uploads.beginUpload({
      type: "file.upload.request",
      fileName: "old.txt",
      mimeType: "text/plain",
      size: 3,
      modifiedAt: "2026-05-02T00:00:00.000Z",
      requestId: "req-duplicate",
    });
    await expect(uploads.receiveFrame(uploadBegins("req-duplicate"))).resolves.toBeNull();
    await expect(uploads.receiveFrame(uploadChunk("req-duplicate", "old"))).resolves.toBeNull();

    await vi.advanceTimersByTimeAsync(25);
    uploads.beginUpload({
      type: "file.upload.request",
      fileName: "new.txt",
      mimeType: "text/plain",
      size: 3,
      modifiedAt: "2026-05-02T00:00:00.000Z",
      requestId: "req-duplicate",
    });
    await vi.advanceTimersByTimeAsync(30);

    await expect(uploads.receiveFrame(uploadBegins("req-duplicate"))).resolves.toBeNull();
    await expect(uploads.receiveFrame(uploadChunk("req-duplicate", "new"))).resolves.toBeNull();
    const path = uploadedPath(paseoHome, "new.txt");
    await expect(uploads.receiveFrame(uploadEnds("req-duplicate"))).resolves.toEqual({
      type: "file.upload.response",
      payload: {
        requestId: "req-duplicate",
        file: {
          type: "uploaded_file",
          id: expect.any(String),
          fileName: "new.txt",
          mimeType: "text/plain",
          size: 3,
          path,
        },
        error: null,
      },
    });
    expect(readFileSync(path, "utf8")).toBe("new");
  });

  it("keeps an active upload alive beyond the initial stale timeout", async () => {
    vi.useFakeTimers();

    const paseoHome = makePaseoHome();
    const uploads = new FileUploadStore({ paseoHome, staleUploadTimeoutMs: 50 });

    uploads.beginUpload({
      type: "file.upload.request",
      fileName: "notes.txt",
      mimeType: "text/plain",
      size: 11,
      modifiedAt: "2026-05-02T00:00:00.000Z",
      requestId: "req-slow-active",
    });

    await vi.advanceTimersByTimeAsync(25);
    await expect(uploads.receiveFrame(uploadBegins("req-slow-active"))).resolves.toBeNull();
    await vi.advanceTimersByTimeAsync(30);
    await expect(uploads.receiveFrame(uploadChunk("req-slow-active", "hello"))).resolves.toBeNull();
    await vi.advanceTimersByTimeAsync(30);
    await expect(
      uploads.receiveFrame(uploadChunk("req-slow-active", " world")),
    ).resolves.toBeNull();

    const path = uploadedPath(paseoHome, "notes.txt");
    await expect(uploads.receiveFrame(uploadEnds("req-slow-active"))).resolves.toEqual({
      type: "file.upload.response",
      payload: {
        requestId: "req-slow-active",
        file: {
          type: "uploaded_file",
          id: expect.any(String),
          fileName: "notes.txt",
          mimeType: "text/plain",
          size: 11,
          path,
        },
        error: null,
      },
    });
    expect(readFileSync(path, "utf8")).toBe("hello world");
  });
});

let uploadCount = 0;

async function uploadNamed(uploads: FileUploadStore, fileName: string) {
  const requestId = `req-named-${uploadCount++}`;
  uploads.beginUpload({
    type: "file.upload.request",
    fileName,
    mimeType: "text/plain",
    size: 11,
    modifiedAt: "2026-05-02T00:00:00.000Z",
    requestId,
  });
  await uploads.receiveFrame(uploadBegins(requestId));
  await uploads.receiveFrame(uploadChunk(requestId, "hello world"));
  const response = await uploads.receiveFrame(uploadEnds(requestId));
  expect(response?.payload.error).toBeNull();
  return response?.payload.file;
}

describe("readImageUploads (photos sent ahead of the message)", () => {
  afterEach(() => {
    for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  async function uploadPhoto(paseoHome: string, fileName: string, text: string) {
    const uploads = new FileUploadStore({ paseoHome });
    uploads.beginUpload({
      type: "file.upload.request",
      fileName,
      mimeType: "image/jpeg",
      size: text.length,
      modifiedAt: "2026-11-20T00:00:00.000Z",
      requestId: `req-${fileName}`,
    });
    await uploads.receiveFrame(uploadBegins(`req-${fileName}`));
    await uploads.receiveFrame(uploadChunk(`req-${fileName}`, text));
    const response = await uploads.receiveFrame(uploadEnds(`req-${fileName}`));
    const file = response?.payload.file;
    if (!file) throw new Error("upload failed");
    return { id: file.id, fileName: file.fileName, mimeType: file.mimeType };
  }

  it("reads uploaded photos back as base64 images, in order", async () => {
    const paseoHome = makePaseoHome();
    const first = await uploadPhoto(paseoHome, "IMG_0001.jpg", "first");
    const second = await uploadPhoto(paseoHome, "IMG 0002.jpg", "second");
    await expect(readImageUploads(paseoHome, [first, second])).resolves.toEqual([
      { data: Buffer.from("first").toString("base64"), mimeType: "image/jpeg" },
      { data: Buffer.from("second").toString("base64"), mimeType: "image/jpeg" },
    ]);
    await expect(readImageUploads(paseoHome, undefined)).resolves.toEqual([]);
  });

  it("only reads inside the uploads folder and only images", async () => {
    const paseoHome = makePaseoHome();
    const photo = await uploadPhoto(paseoHome, "IMG_0001.jpg", "x");
    await expect(readImageUploads(paseoHome, [{ ...photo, id: "../../etc" }])).rejects.toThrow(
      "Not an upload id",
    );
    await expect(
      readImageUploads(paseoHome, [{ ...photo, fileName: "../../../secret.jpg" }]),
    ).rejects.toThrow("no longer on the host");
    await expect(
      readImageUploads(paseoHome, [{ ...photo, mimeType: "text/plain" }]),
    ).rejects.toThrow("Not an image");
  });

  it("fails clearly when the upload is gone", async () => {
    const paseoHome = makePaseoHome();
    await expect(
      readImageUploads(paseoHome, [
        {
          id: "upload_00000000-0000-4000-8000-000000000000",
          fileName: "IMG_0001.jpg",
          mimeType: "image/jpeg",
        },
      ]),
    ).rejects.toThrow("Uploaded photo is no longer on the host: IMG_0001.jpg");
  });
});

describe("R11 acknowledged window and offset resume", () => {
  afterEach(() => {
    vi.useRealTimers();
    for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  function request(requestId: string, extra: { ack?: boolean; resumeKey?: string } = {}) {
    return {
      type: "file.upload.request" as const,
      fileName: "notes.txt",
      mimeType: "text/plain",
      size: 11,
      modifiedAt: "2026-05-02T00:00:00.000Z",
      requestId,
      ...extra,
    };
  }

  it("acks the begin with offset 0 and every chunk with the bytes held", async () => {
    const uploads = new FileUploadStore({ paseoHome: makePaseoHome() });
    const acks: number[] = [];
    uploads.beginUpload(request("r1", { ack: true }), undefined, undefined, (o) => acks.push(o));
    await uploads.receiveFrame(uploadBegins("r1"));
    await uploads.receiveFrame(uploadChunk("r1", "hello"));
    await uploads.receiveFrame(uploadChunk("r1", " world"));
    expect(acks).toEqual([0, 5, 11]);
  });

  it("does not ack a request that did not ask for acks (older clients)", async () => {
    const uploads = new FileUploadStore({ paseoHome: makePaseoHome() });
    const acks: number[] = [];
    uploads.beginUpload(request("r1"), undefined, undefined, (o) => acks.push(o));
    await uploads.receiveFrame(uploadBegins("r1"));
    await uploads.receiveFrame(uploadChunk("r1", "hello"));
    expect(acks).toEqual([]);
  });

  it("resumes on a new socket from the bytes the dropped socket delivered", async () => {
    const paseoHome = makePaseoHome();
    const uploads = new FileUploadStore({ paseoHome });
    const oldSocket = {};
    const newSocket = {};
    const cancel = uploads.beginUpload(
      request("r1", { ack: true, resumeKey: "msg-1:photo-1" }),
      oldSocket,
    );
    await uploads.receiveFrame(uploadBegins("r1"), oldSocket);
    await uploads.receiveFrame(uploadChunk("r1", "hello"), oldSocket);
    await cancel(); // the socket went away

    const acks: number[] = [];
    let response: unknown = null;
    uploads.beginUpload(
      request("r2", { ack: true, resumeKey: "msg-1:photo-1" }),
      newSocket,
      (r) => (response = r),
      (o) => acks.push(o),
    );
    await uploads.receiveFrame(uploadBegins("r2"), newSocket);
    expect(acks).toEqual([5]);
    await uploads.receiveFrame(uploadChunk("r2", " world"), newSocket);
    await uploads.receiveFrame(uploadEnds("r2"), newSocket);
    expect(acks).toEqual([5, 11]);
    expect(response).toMatchObject({ payload: { requestId: "r2", error: null } });
    expect(readFileSync(uploadedPath(paseoHome, "notes.txt"), "utf8")).toBe("hello world");
    expect(readdirSync(join(paseoHome, "uploads"))).toHaveLength(1);
  });

  it("takes over a live upload whose socket has not been noticed dead yet", async () => {
    const paseoHome = makePaseoHome();
    const uploads = new FileUploadStore({ paseoHome });
    const halfOpen = {};
    const fresh = {};
    let oldFinished = false;
    uploads.beginUpload(
      request("r1", { ack: true, resumeKey: "k" }),
      halfOpen,
      () => (oldFinished = true),
    );
    await uploads.receiveFrame(uploadBegins("r1"), halfOpen);
    await uploads.receiveFrame(uploadChunk("r1", "hel"), halfOpen);
    const acks: number[] = [];
    uploads.beginUpload(request("r2", { ack: true, resumeKey: "k" }), fresh, undefined, (o) =>
      acks.push(o),
    );
    await uploads.receiveFrame(uploadBegins("r2"), fresh);
    expect(oldFinished).toBe(true);
    expect(acks).toEqual([3]);
    // Late frames of the old socket are ignored.
    await expect(uploads.receiveFrame(uploadChunk("r1", "XX"), halfOpen)).resolves.toBeNull();
    await uploads.receiveFrame(uploadChunk("r2", "lo world"), fresh);
    const done = await uploads.receiveFrame(uploadEnds("r2"), fresh);
    expect(done?.payload.error).toBeNull();
    expect(readFileSync(uploadedPath(paseoHome, "notes.txt"), "utf8")).toBe("hello world");
  });

  it("starts from 0 when the parked bytes are for a different file", async () => {
    const paseoHome = makePaseoHome();
    const uploads = new FileUploadStore({ paseoHome });
    const socket = {};
    const first = uploads.beginUpload(request("r1", { ack: true, resumeKey: "k" }), socket);
    await uploads.receiveFrame(uploadBegins("r1"), socket);
    await uploads.receiveFrame(uploadChunk("r1", "abc"), socket);
    await first();
    const acks: number[] = [];
    const other = { ...request("r2", { ack: true, resumeKey: "k" }), size: 4 };
    uploads.beginUpload(other, socket, undefined, (o) => acks.push(o));
    await uploads.receiveFrame(uploadBegins("r2"), socket);
    expect(acks).toEqual([0]);
    expect(readdirSync(join(paseoHome, "uploads"))).toHaveLength(1);
  });

  it("deletes parked bytes after the stale timeout", async () => {
    vi.useFakeTimers();
    const paseoHome = makePaseoHome();
    const uploads = new FileUploadStore({ paseoHome, staleUploadTimeoutMs: 1_000 });
    const socket = {};
    const cancel = uploads.beginUpload(request("r1", { ack: true, resumeKey: "k" }), socket);
    await uploads.receiveFrame(uploadBegins("r1"), socket);
    await uploads.receiveFrame(uploadChunk("r1", "hello"), socket);
    await cancel();
    expect(readdirSync(join(paseoHome, "uploads"))).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1_001);
    await vi.waitFor(() => expect(readdirSync(join(paseoHome, "uploads"))).toHaveLength(0));
  });

  it("still deletes the partial file of an upload without a resumeKey", async () => {
    const paseoHome = makePaseoHome();
    const uploads = new FileUploadStore({ paseoHome });
    const socket = {};
    const cancel = uploads.beginUpload(request("r1", { ack: true }), socket);
    await uploads.receiveFrame(uploadBegins("r1"), socket);
    await uploads.receiveFrame(uploadChunk("r1", "hello"), socket);
    await cancel();
    expect(readdirSync(join(paseoHome, "uploads"))).toHaveLength(0);
  });

  it("PASEO_UPLOAD_ACKS=0 turns the feature off", () => {
    expect(uploadAcksEnabled({})).toBe(true);
    expect(uploadAcksEnabled({ PASEO_UPLOAD_ACKS: "0" })).toBe(false);
  });
});

function makePaseoHome(): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "file-upload-test-")));
  tempDirs.push(root);
  return root;
}

function uploadBegins(requestId: string): FileTransferFrame {
  return decodeUploadFrame(
    encodeFileTransferFrame({
      opcode: FileTransferOpcode.FileBegin,
      requestId,
      metadata: {
        mime: "text/plain",
        size: 11,
        encoding: "binary",
        modifiedAt: "2026-05-02T00:00:00.000Z",
        fileName: "notes.txt",
      },
    }),
  );
}

function uploadChunk(requestId: string, text: string): FileTransferFrame {
  return decodeUploadFrame(
    encodeFileTransferFrame({
      opcode: FileTransferOpcode.FileChunk,
      requestId,
      payload: new TextEncoder().encode(text),
    }),
  );
}

function uploadEnds(requestId: string): FileTransferFrame {
  return decodeUploadFrame(
    encodeFileTransferFrame({
      opcode: FileTransferOpcode.FileEnd,
      requestId,
    }),
  );
}

function decodeUploadFrame(bytes: Uint8Array): FileTransferFrame {
  const frame = decodeFileTransferFrame(bytes);
  if (!frame) {
    throw new Error("Expected file transfer frame");
  }
  return frame;
}

function uploadedPath(paseoHome: string, fileName: string): string {
  const root = join(paseoHome, "uploads");
  const file = readdirSync(root)
    .map((id) => join(root, id, fileName))
    .find((candidate) => existsSync(candidate));
  if (!file) throw new Error(`Upload file ${fileName} is missing`);
  return file;
}
