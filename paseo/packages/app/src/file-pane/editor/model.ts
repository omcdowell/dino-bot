import type { FileVersion, FileWriteResult } from "@getpaseo/protocol/messages";

export type FileEditorStatus = "clean" | "dirty" | "saving" | "conflict" | "error";
export type FileLineSeparator = "\n" | "\r\n" | "\r";

/** The daemon refuses to write over a larger file, as it does over a binary one. */
export const MAX_EDITABLE_FILE_BYTES = 1024 * 1024;

export interface FileEditorSnapshot {
  status: FileEditorStatus;
  content: string;
  lineSeparator: FileLineSeparator;
  modified: boolean;
  version: FileVersion;
  /** The newest state of the file on disk that is known. A failed read does not change it. */
  observedVersion: FileVersion;
  observedText: boolean;
  error: string | null;
  /** Why the newest read failed; null once the state on disk is known again. */
  checkError: string | null;
}

export type FileConflictCallout =
  | { kind: "changed"; canOverwrite: boolean }
  | { kind: "deleted" }
  | { kind: "checkFailed" };

export interface FileEditorFile {
  content: string;
  hasBom: boolean;
  version: Extract<FileVersion, { status: "ready" }>;
}

export interface FileEditorSession {
  write(input: {
    content: string;
    expectedModifiedAt: string;
    expectedRevision?: string;
  }): Promise<FileWriteResult>;
}

export type FileEditorObservation =
  | { status: "ready"; file: FileEditorFile }
  | { status: "notText"; version: ReadyFileVersion }
  | FailedFileCheck
  | Extract<FileVersion, { status: "missing" }>;

type ReadyFileVersion = Extract<FileVersion, { status: "ready" }>;

/** The file could not be read, which says nothing about what is on disk. */
type FailedFileCheck = Extract<FileVersion, { status: "error" }>;

type KnownFileObservation = Exclude<FileEditorObservation, FailedFileCheck>;

export interface FileObservationSource {
  subscribe(listener: () => void): () => void;
  getObservation(): FileEditorObservation | null;
  refresh(): void;
}

type ObservedDiskState = KnownFileObservation | { status: "unsettled"; version: FileVersion };

export interface FileEditorClock {
  setTimeout(callback: () => void, delayMs: number): ReturnType<typeof setTimeout>;
  clearTimeout(handle: ReturnType<typeof setTimeout>): void;
}

const systemClock: FileEditorClock = {
  setTimeout(callback, delay) {
    return globalThis.setTimeout(callback, delay);
  },
  clearTimeout(handle) {
    globalThis.clearTimeout(handle);
  },
};

export class FileEditorModel {
  private readonly session: FileEditorSession;
  private readonly clock: FileEditorClock;
  private readonly listeners = new Set<() => void>();
  private snapshot: FileEditorSnapshot;
  private autosave: ReturnType<typeof setTimeout> | null = null;
  private saveSequence = 0;
  private disposed = false;
  private observedWhileSaving: KnownFileObservation | null = null;
  private observed: ObservedDiskState;
  private lastReceivedObservation: FileEditorObservation | null = null;
  private refreshObservation: (() => void) | null = null;
  private reloadRequested = false;
  private persistedContent: string;
  private hasBom: boolean;
  private unsubscribeObservationSource: (() => void) | null = null;

  constructor(input: {
    file: FileEditorFile;
    session: FileEditorSession;
    clock?: FileEditorClock;
  }) {
    this.session = input.session;
    this.clock = input.clock ?? systemClock;
    this.persistedContent = input.file.content;
    this.hasBom = input.file.hasBom;
    this.observed = { status: "ready", file: input.file };
    this.snapshot = {
      status: "clean",
      content: input.file.content,
      lineSeparator: detectLineSeparator(input.file.content),
      modified: false,
      version: input.file.version,
      observedVersion: input.file.version,
      observedText: true,
      error: null,
      checkError: null,
    };
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  getSnapshot = (): FileEditorSnapshot => this.snapshot;

  connectFileObservations(source: FileObservationSource): void {
    this.disconnectFileObservations();
    this.refreshObservation = source.refresh;
    const receiveObservation = () => {
      const observation = source.getObservation();
      if (observation) this.receiveFileObservation(observation);
    };
    this.unsubscribeObservationSource = source.subscribe(receiveObservation);
    receiveObservation();
  }

  disconnectFileObservations(): void {
    this.unsubscribeObservationSource?.();
    this.unsubscribeObservationSource = null;
    this.refreshObservation = null;
  }

  edit(content: string): void {
    if (this.disposed || content === this.snapshot.content) return;
    this.reloadRequested = false;
    const modified = content !== this.persistedContent;
    let status: FileEditorStatus = modified ? "dirty" : "clean";
    if (this.snapshot.status === "conflict") {
      status = "conflict";
    }
    this.setSnapshot({ ...this.snapshot, status, content, modified, error: null });
    if (status === "dirty") this.scheduleAutosave();
    else this.clearAutosave();
  }

  async save(): Promise<void> {
    if (this.disposed || (this.snapshot.status !== "dirty" && this.snapshot.status !== "error")) {
      return;
    }
    if (this.snapshot.observedVersion.status !== "ready" || !this.snapshot.observedText) {
      this.enterConflict(this.snapshot.observedVersion);
      return;
    }
    await this.performWrite(this.snapshot.observedVersion);
  }

  receiveFileObservation(observation: FileEditorObservation): void {
    if (this.disposed || observation === this.lastReceivedObservation) return;
    this.lastReceivedObservation = observation;
    if (observation.status === "error") {
      // Keep the last known state: a conflict stays, and a save is still checked against the
      // last version read, so the daemon refuses it if the file has changed since.
      this.reloadRequested = false;
      this.setSnapshot({ ...this.snapshot, checkError: observation.error });
      return;
    }
    const version = observationVersion(observation);
    this.observed = observation;
    this.setSnapshot({
      ...this.snapshot,
      observedVersion: version,
      observedText: observation.status !== "notText",
      checkError: null,
    });
    if (
      observation.status === "notText" &&
      (this.snapshot.status === "clean" ||
        (this.reloadRequested && this.snapshot.status !== "saving"))
    ) {
      this.dropText();
      return;
    }
    if (this.snapshot.status === "saving") {
      this.observedWhileSaving = observation;
      return;
    }
    if (observation.status !== "ready") {
      this.reloadRequested = false;
      this.enterConflict(version);
      return;
    }
    if (this.reloadRequested) {
      this.reloadRequested = false;
      this.applyFile(observation.file);
      return;
    }
    if (observation.file.content === this.persistedContent) {
      this.adoptUnchangedFile(observation.file);
      return;
    }
    if (this.snapshot.status === "clean") {
      this.applyFile(observation.file);
      return;
    }
    this.enterConflict(version);
  }

  async overwrite(): Promise<void> {
    if (this.disposed || this.snapshot.status !== "conflict") return;
    if (this.snapshot.observedVersion.status !== "ready" || !canOverwrite(this.snapshot)) return;
    await this.performWrite(this.snapshot.observedVersion);
  }

  async reload(): Promise<void> {
    if (this.disposed) return;
    if (this.observed.status === "notText") {
      this.dropText();
      return;
    }
    if (this.observed.status !== "ready") {
      this.reloadRequested = true;
      this.refreshObservation?.();
      return;
    }
    this.applyFile(this.observed.file);
  }

  dispose(): void {
    this.disposed = true;
    this.reloadRequested = false;
    this.saveSequence += 1;
    this.clearAutosave();
    this.disconnectFileObservations();
    this.listeners.clear();
  }

  suspendAutosave(): () => void {
    const wasScheduled = this.autosave !== null;
    this.clearAutosave();
    let resumed = false;
    return () => {
      if (resumed || this.disposed) return;
      resumed = true;
      if (wasScheduled && this.snapshot.status === "dirty") this.scheduleAutosave();
    };
  }

  private async performWrite(
    expectedVersion: Extract<FileVersion, { status: "ready" }>,
  ): Promise<void> {
    this.clearAutosave();
    const sequence = ++this.saveSequence;
    const content = this.snapshot.content;
    const hasBom = this.hasBom;
    this.observedWhileSaving = null;
    this.setSnapshot({ ...this.snapshot, status: "saving", error: null });
    const serializedContent = hasBom ? `\uFEFF${content}` : content;
    let result: FileWriteResult;
    try {
      result = await this.session.write({
        content: serializedContent,
        expectedModifiedAt: expectedVersion.modifiedAt,
        expectedRevision: expectedVersion.revision,
      });
    } catch (error) {
      if (this.disposed || sequence !== this.saveSequence) return;
      this.setSnapshot({
        ...this.snapshot,
        status: "error",
        error: error instanceof Error ? error.message : String(error),
      });
      return;
    }
    if (this.disposed || sequence !== this.saveSequence) return;
    if (result.status === "error") {
      this.setSnapshot({ ...this.snapshot, status: "error", error: result.error });
      return;
    }
    if (result.status === "conflict") {
      this.observed = { status: "unsettled", version: result.version };
      this.enterConflict(result.version);
      return;
    }

    const writtenVersion: Extract<FileVersion, { status: "ready" }> = {
      status: "ready",
      cwd: this.snapshot.version.cwd,
      path: this.snapshot.version.path,
      size: result.size,
      modifiedAt: result.modifiedAt,
      revision: result.revision,
    };
    const pending = this.takeObservedWhileSaving(expectedVersion);
    this.persistedContent = content;
    if (pending && !observationMatchesWrite(pending, content, hasBom)) {
      const pendingVersion = observationVersion(pending);
      this.observed = pending;
      this.setSnapshot({
        ...this.snapshot,
        status: "conflict",
        modified: this.snapshot.content !== this.persistedContent,
        version: writtenVersion,
        observedVersion: pendingVersion,
        error: null,
        checkError: null,
      });
      return;
    }
    const settledVersion = pending?.status === "ready" ? pending.file.version : writtenVersion;
    this.observed = pending ?? { status: "unsettled", version: writtenVersion };
    const modified = this.snapshot.content !== this.persistedContent;
    this.setSnapshot({
      ...this.snapshot,
      status: modified ? "dirty" : "clean",
      modified,
      version: settledVersion,
      observedVersion: settledVersion,
      error: null,
      checkError: null,
    });
    if (modified) this.scheduleAutosave();
  }

  private applyFile(file: FileEditorFile): void {
    this.clearAutosave();
    this.saveSequence += 1;
    this.persistedContent = file.content;
    this.hasBom = file.hasBom;
    this.observed = { status: "ready", file };
    this.setSnapshot({
      status: "clean",
      content: file.content,
      lineSeparator: detectLineSeparator(file.content),
      modified: false,
      version: file.version,
      observedVersion: file.version,
      observedText: true,
      error: null,
      checkError: null,
    });
  }

  /** The file has no text to show, so the pane closes the editor. */
  private dropText(): void {
    this.clearAutosave();
    this.reloadRequested = false;
    this.saveSequence += 1;
    this.setSnapshot({
      ...this.snapshot,
      status: "clean",
      content: this.persistedContent,
      modified: false,
      error: null,
      checkError: null,
    });
  }

  private takeObservedWhileSaving(
    replacedVersion: Extract<FileVersion, { status: "ready" }>,
  ): KnownFileObservation | null {
    const observation = this.observedWhileSaving;
    this.observedWhileSaving = null;
    // A read of the text this save replaced finished late. It is not a change after the save.
    if (observation?.status === "ready" && sameVersion(observation.file.version, replacedVersion)) {
      return null;
    }
    return observation;
  }

  private enterConflict(version: FileVersion): void {
    this.clearAutosave();
    this.setSnapshot({
      ...this.snapshot,
      status: "conflict",
      modified: this.snapshot.content !== this.persistedContent,
      observedVersion: version,
      error: version.status === "error" ? version.error : null,
      checkError: null,
    });
  }

  private adoptUnchangedFile(file: FileEditorFile): void {
    this.hasBom = file.hasBom;
    this.observed = { status: "ready", file };
    const modified = this.snapshot.content !== this.persistedContent;
    const recovering = this.snapshot.status === "conflict";
    let status = this.snapshot.status;
    if (recovering) status = modified ? "dirty" : "clean";
    this.setSnapshot({
      ...this.snapshot,
      status,
      modified,
      version: file.version,
      observedVersion: file.version,
      error: recovering ? null : this.snapshot.error,
    });
    if (status === "dirty") this.scheduleAutosave();
    else this.clearAutosave();
  }

  private scheduleAutosave(): void {
    this.clearAutosave();
    this.autosave = this.clock.setTimeout(() => {
      this.autosave = null;
      void this.save();
    }, 800);
  }

  private clearAutosave(): void {
    if (!this.autosave) return;
    this.clock.clearTimeout(this.autosave);
    this.autosave = null;
  }

  private setSnapshot(snapshot: FileEditorSnapshot): void {
    this.snapshot = snapshot;
    for (const listener of this.listeners) listener();
  }
}

export function getFileConflictCallout(snapshot: FileEditorSnapshot): FileConflictCallout | null {
  if (snapshot.status !== "conflict") {
    return snapshot.checkError === null ? null : { kind: "checkFailed" };
  }
  switch (snapshot.observedVersion.status) {
    case "ready":
      return { kind: "changed", canOverwrite: canOverwrite(snapshot) };
    case "missing":
      return { kind: "deleted" };
    case "error":
      return { kind: "checkFailed" };
    default:
      return assertNever(snapshot.observedVersion);
  }
}

function canOverwrite(snapshot: FileEditorSnapshot): boolean {
  const { observedVersion, observedText, modified } = snapshot;
  if (observedVersion.status !== "ready" || !observedText) return false;
  return modified && observedVersion.size <= MAX_EDITABLE_FILE_BYTES;
}

function assertNever(value: never): never {
  throw new Error(`Unexpected file version: ${JSON.stringify(value)}`);
}

function detectLineSeparator(content: string): FileLineSeparator {
  for (let index = 0; index < content.length; index += 1) {
    const character = content.charCodeAt(index);
    if (character === 10) return "\n";
    if (character === 13) return content.charCodeAt(index + 1) === 10 ? "\r\n" : "\r";
  }
  return "\n";
}

function sameVersion(
  left: Extract<FileVersion, { status: "ready" }>,
  right: Extract<FileVersion, { status: "ready" }>,
): boolean {
  if (left.revision !== undefined && right.revision !== undefined) {
    return left.revision === right.revision;
  }
  return left.modifiedAt === right.modifiedAt && left.size === right.size;
}

function observationVersion(observation: KnownFileObservation): FileVersion {
  if (observation.status === "ready") return observation.file.version;
  return observation.status === "missing" ? observation : observation.version;
}

function observationMatchesWrite(
  observation: KnownFileObservation,
  content: string,
  hasBom: boolean,
): boolean {
  return (
    observation.status === "ready" &&
    observation.file.content === content &&
    observation.file.hasBom === hasBom
  );
}
