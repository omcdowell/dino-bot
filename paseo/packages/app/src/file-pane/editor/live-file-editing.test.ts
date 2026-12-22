import type { FileReadResult } from "@getpaseo/client/internal/daemon-client";
import type { FileVersion, FileWriteResult } from "@getpaseo/protocol/messages";
import { describe, expect, test } from "vitest";
import { LiveFileModel } from "../live-file/model";
import { FileEditorModel, getFileConflictCallout } from "./model";
import { createFileObservationSource } from "./observation-source";

const target = { cwd: "/workspace", path: "file.ts" };
const CHANGED_DURING_READ = "File changed during transfer";

type ReadyVersion = Extract<FileVersion, { status: "ready" }>;

/** A daemon with one file: it watches, reads and, like the real one, refuses a write based on an old revision. */
class FakeDaemon {
  writes: string[] = [];
  private revision = 1;
  private failure: string | null = null;
  private onVersion: ((version: FileVersion) => void) | null = null;
  private heldWrites: Array<() => void> | null = null;

  constructor(private disk: string | null) {}

  get content(): string | null {
    return this.disk;
  }

  subscribe = async (_target: unknown, onVersion: (version: FileVersion) => void) => {
    this.onVersion = onVersion;
    return { initial: this.version(), unsubscribe: () => (this.onVersion = null) };
  };

  read = async (): Promise<FileReadResult> => {
    if (this.failure) throw new Error(this.failure);
    if (this.disk === null) throw new Error("File not found");
    const { size, modifiedAt, revision } = this.version() as ReadyVersion;
    return {
      bytes: new TextEncoder().encode(this.disk),
      mime: "text/plain",
      kind: this.disk.includes("\0") ? "binary" : "text",
      path: target.path,
      size,
      modifiedAt,
      revision,
    };
  };

  write = async (input: {
    content: string;
    expectedRevision?: string;
  }): Promise<FileWriteResult> => {
    this.writes.push(input.content);
    const result = this.applyWrite(input);
    if (this.heldWrites) await new Promise<void>((resolve) => this.heldWrites?.push(resolve));
    return result;
  };

  holdWriteResponses(): void {
    this.heldWrites = [];
  }

  releaseWriteResponses(): void {
    for (const release of this.heldWrites ?? []) release();
    this.heldWrites = null;
  }

  failReads(message: string): void {
    this.failure = message;
  }

  allowReads(): void {
    this.failure = null;
  }

  async change(content: string | null): Promise<void> {
    this.disk = content;
    this.revision += 1;
    await this.notify();
  }

  async notify(version = this.version()): Promise<void> {
    this.onVersion?.(version);
    await settle();
  }

  private applyWrite(input: { content: string; expectedRevision?: string }): FileWriteResult {
    const version = this.version();
    if (this.disk?.includes("\0") || (this.disk?.length ?? 0) > 1024 * 1024) {
      return { status: "error", error: "This file cannot be edited" };
    }
    if (version.status !== "ready" || version.revision !== input.expectedRevision) {
      return { status: "conflict", version };
    }
    this.disk = input.content;
    this.revision += 1;
    const { size, modifiedAt, revision } = this.version() as ReadyVersion;
    return { status: "written", size, modifiedAt, revision };
  }

  private version(): FileVersion {
    if (this.disk === null) return { status: "missing", ...target };
    return {
      status: "ready",
      ...target,
      size: this.disk.length,
      modifiedAt: `time-${this.revision}`,
      revision: `revision-${this.revision}`,
    };
  }
}

async function settle(): Promise<void> {
  await new Promise((resolve) => setImmediate(resolve));
}

async function openEditor(content = "one") {
  const daemon = new FakeDaemon(content);
  const live = new LiveFileModel();
  live.open({ target, session: daemon, liveUpdates: true });
  await settle();
  const opened = live.getObservation();
  if (opened?.status !== "ready") throw new Error("The file did not open");
  const model = new FileEditorModel({
    file: { content, hasBom: false, version: opened.version },
    session: daemon,
    // Autosave never fires on its own here: tests call save().
    clock: {
      setTimeout: () => 1 as unknown as ReturnType<typeof setTimeout>,
      clearTimeout() {},
    },
  });
  model.connectFileObservations(createFileObservationSource(live));
  return { daemon, live, model };
}

function view(model: FileEditorModel) {
  const snapshot = model.getSnapshot();
  return {
    status: snapshot.status,
    content: snapshot.content,
    callout: getFileConflictCallout(snapshot)?.kind ?? null,
  };
}

describe("editing a live file", () => {
  test("a failed read without unsaved edits is not a conflict and the next read shows the new text", async () => {
    const { daemon, model } = await openEditor();
    daemon.failReads(CHANGED_DURING_READ);
    await daemon.change("tw");
    expect(view(model)).toEqual({ status: "clean", content: "one", callout: "checkFailed" });

    daemon.allowReads();
    await daemon.change("two");

    expect(view(model)).toEqual({ status: "clean", content: "two", callout: null });
  });

  test("a failed read without unsaved edits clears when the next read has the same text", async () => {
    const { daemon, model } = await openEditor();
    daemon.failReads(CHANGED_DURING_READ);
    await daemon.notify();
    daemon.allowReads();
    await daemon.notify();

    expect(view(model)).toEqual({ status: "clean", content: "one", callout: null });
  });

  test("a failed read leaves unsaved edits saveable once the unchanged file is read", async () => {
    const { daemon, model } = await openEditor();
    model.edit("local");
    daemon.failReads(CHANGED_DURING_READ);
    await daemon.notify();
    expect(view(model)).toEqual({ status: "dirty", content: "local", callout: "checkFailed" });

    daemon.allowReads();
    await daemon.notify();
    expect(view(model)).toEqual({ status: "dirty", content: "local", callout: null });
    await model.save();

    expect(view(model)).toEqual({ status: "clean", content: "local", callout: null });
    expect(daemon.content).toBe("local");
  });

  test("a save right after a failed read of an unchanged file is written", async () => {
    const { daemon, model } = await openEditor();
    model.edit("local");
    daemon.failReads("Connection lost");
    await daemon.notify();

    await model.save();

    expect(view(model)).toEqual({ status: "clean", content: "local", callout: null });
    expect(daemon.content).toBe("local");
  });

  test("a save after a failed read never overwrites a disk change that was not read", async () => {
    const { daemon, model } = await openEditor();
    model.edit("local");
    daemon.failReads(CHANGED_DURING_READ);
    await daemon.change("external");

    await model.save();

    expect(view(model)).toEqual({ status: "conflict", content: "local", callout: "changed" });
    expect(daemon.content).toBe("external");
  });

  test("a failed read during a save does not turn the finished save into a conflict", async () => {
    const { daemon, model } = await openEditor();
    model.edit("local");
    daemon.holdWriteResponses();
    const save = model.save();
    daemon.failReads(CHANGED_DURING_READ);
    await daemon.notify();
    daemon.releaseWriteResponses();
    await save;

    expect(view(model)).toMatchObject({ status: "clean", content: "local" });
  });

  test("the text a save replaced, read while saving, does not turn the save into a conflict", async () => {
    const { model } = await openEditor();
    const beforeSave = model.getSnapshot().observedVersion as ReadyVersion;
    model.edit("local");
    const save = model.save();
    model.receiveFileObservation({
      status: "ready",
      file: { content: "one", hasBom: false, version: beforeSave },
    });
    await save;

    expect(view(model)).toEqual({ status: "clean", content: "local", callout: null });
  });

  test("a disk change under unsaved edits is a conflict that a later failed read does not hide", async () => {
    const { daemon, model } = await openEditor();
    model.edit("local");
    await daemon.change("external");
    expect(view(model)).toEqual({ status: "conflict", content: "local", callout: "changed" });

    daemon.failReads(CHANGED_DURING_READ);
    await daemon.notify();
    expect(view(model)).toEqual({ status: "conflict", content: "local", callout: "changed" });
    await model.overwrite();

    expect(daemon.content).toBe("local");
  });

  test("overwriting refuses a newer disk change whose read failed", async () => {
    const { daemon, model } = await openEditor();
    model.edit("local");
    await daemon.change("external");
    daemon.failReads(CHANGED_DURING_READ);
    await daemon.change("newer external");

    await model.overwrite();

    expect(view(model)).toEqual({ status: "conflict", content: "local", callout: "changed" });
    expect(daemon.content).toBe("newer external");
  });

  test("a deleted file is reported, with and without unsaved edits", async () => {
    const unedited = await openEditor();
    await unedited.daemon.change(null);
    expect(view(unedited.model)).toMatchObject({ content: "one", callout: "deleted" });

    const edited = await openEditor();
    edited.model.edit("local");
    await edited.daemon.change(null);
    expect(view(edited.model)).toEqual({
      status: "conflict",
      content: "local",
      callout: "deleted",
    });
    await edited.model.save();
    expect(edited.daemon.writes).toEqual([]);
  });

  test("a deleted file stays reported when a later read fails for another reason", async () => {
    const { daemon, live, model } = await openEditor();
    await daemon.change(null);
    daemon.failReads("Connection lost");
    live.refresh();
    await settle();

    expect(view(model)).toMatchObject({ content: "one", callout: "deleted" });
  });

  test("a deleted file without unsaved edits keeps the open copy and offers the new text when it comes back", async () => {
    const { daemon, model } = await openEditor();
    await daemon.change(null);
    await daemon.change("recreated");

    expect(view(model)).toEqual({ status: "conflict", content: "one", callout: "changed" });
    expect(getFileConflictCallout(model.getSnapshot())).toEqual({
      kind: "changed",
      canOverwrite: false,
    });
  });

  test("a read error that lasts is shown as a failed check until a read succeeds", async () => {
    const { daemon, live, model } = await openEditor();
    daemon.failReads("Permission denied");
    await daemon.change("external");
    live.refresh();
    await settle();
    expect(view(model)).toEqual({ status: "clean", content: "one", callout: "checkFailed" });

    daemon.allowReads();
    live.refresh();
    await settle();
    expect(view(model)).toEqual({ status: "clean", content: "external", callout: null });
  });

  describe.each([
    ["binary", "\0\u0001"],
    ["larger than the editor allows", "x".repeat(1024 * 1024 + 1)],
  ])("when the file on disk becomes %s", (_name, uneditable) => {
    test("unsaved text stays, and overwriting, which the daemon refuses, is not offered", async () => {
      const { daemon, model } = await openEditor();
      model.edit("local");
      await daemon.change("external");
      await daemon.change(uneditable);
      expect(view(model)).toEqual({ status: "conflict", content: "local", callout: "changed" });
      expect(getFileConflictCallout(model.getSnapshot())).toMatchObject({ canOverwrite: false });
      await model.overwrite();
      expect(daemon.writes).toEqual([]);

      await daemon.change("text again");
      await model.overwrite();
      expect(daemon.content).toBe("local");
      expect(view(model)).toEqual({ status: "clean", content: "local", callout: null });
    });

    test("reloading drops the unsaved text", async () => {
      const { daemon, model } = await openEditor();
      model.edit("local");
      await daemon.change(uneditable);

      await model.reload();
      expect(view(model)).toMatchObject({ status: "clean", callout: null });
    });

    test("without unsaved text there is no message", async () => {
      const { daemon, model } = await openEditor();
      await daemon.change(uneditable);
      expect(view(model)).toMatchObject({ status: "clean", callout: null });
    });
  });

  test("text typed just as the file becomes binary is kept and does not overwrite it", async () => {
    const { daemon, model } = await openEditor();
    await daemon.change("\0");
    model.edit("late");
    await model.save();

    expect(daemon.content).toBe("\0");
    expect(view(model)).toEqual({ status: "conflict", content: "late", callout: "changed" });
  });
});
