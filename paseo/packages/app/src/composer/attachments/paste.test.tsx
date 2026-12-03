// @vitest-environment jsdom
import { Blob as NodeBlob, File as NodeFile } from "node:buffer";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DroppedItem } from "@/components/file-drop/types";
import { handleNativePaste, type NativePastedFile } from "@/components/file-drop/pasted-items";
import { EditingTextInput as WebEditingTextInput } from "@/components/ui/text-input/text-input.web";
import { FakeComposer } from "@/test/fake-composer";

// A paste is a drop through the keyboard: the composer's text input hands every pasted file to
// the composer as the item a drop of it would be, and the composer attaches it through the one
// attach path (the + button's images and uploads). These tests start at the input's paste
// handler, native and web, and end at what the fake host received.

let container: HTMLDivElement | null = null;
let root: Root | null = null;

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
});

/** The composer's paste wiring: every paste becomes one drop on the fake composer. */
function pasteTarget() {
  const composer = new FakeComposer();
  const drops: Array<Promise<void>> = [];
  const pastes: DroppedItem[][] = [];
  const reads: string[] = [];
  const runtime = {
    readDesktopFileBytes: async (path: string): Promise<Uint8Array> => {
      throw new Error(`Unexpected desktop read: ${path}`);
    },
    readUriBytes: async (uri: string) => {
      reads.push(uri);
      return new Uint8Array(3);
    },
  };
  const onPasteFiles = (items: DroppedItem[]) => {
    pastes.push(items);
    drops.push(composer.drop(items, runtime));
  };
  return {
    composer,
    pastes,
    reads,
    onPasteFiles,
    settled: () => Promise.all(drops),
  };
}

function pastedFile(fileName: string, type: string, fileSize = 3): NativePastedFile {
  return { fileName, fileSize, type, uri: `file:///tmp/paste-input/u/0/${fileName}` };
}

describe("pasting files on native (the iOS paste input's onPaste)", () => {
  it("attaches a photo as an image and a PDF and a video as uploads, in one paste", async () => {
    const target = pasteTarget();
    const onPasteError = vi.fn();
    handleNativePaste(
      null,
      [
        pastedFile("IMG_0001.jpeg", "image/jpeg"),
        pastedFile("Quarterly report.pdf", "application/pdf"),
        pastedFile("clip.mov", "video/quicktime"),
      ],
      { onPasteFiles: target.onPasteFiles, onPasteError },
    );
    await target.settled();

    expect(target.pastes).toHaveLength(1);
    expect(target.composer.persisted).toEqual([
      {
        source: "uri:file:///tmp/paste-input/u/0/IMG_0001.jpeg",
        mimeType: "image/jpeg",
        fileName: "IMG_0001.jpeg",
      },
    ]);
    expect(target.composer.images).toHaveLength(1);
    expect(target.composer.uploads).toEqual([
      { fileName: "Quarterly report.pdf", mimeType: "application/pdf", size: 3 },
      { fileName: "clip.mov", mimeType: "video/quicktime", size: 3 },
    ]);
    expect(target.composer.attached).toEqual(["Quarterly report.pdf", "clip.mov"]);
    expect(onPasteError).not.toHaveBeenCalled();
  });

  it("attaches the files it could read and reports the one it could not", async () => {
    const target = pasteTarget();
    const onPasteError = vi.fn();
    handleNativePaste(
      "Could not save the pasted archive.zip.",
      [pastedFile("data.csv", "text/csv")],
      { onPasteFiles: target.onPasteFiles, onPasteError },
    );
    await target.settled();

    expect(target.composer.attached).toEqual(["data.csv"]);
    expect(onPasteError).toHaveBeenCalledWith("Could not save the pasted archive.zip.");
  });

  it("attaches nothing for a text paste (the input pastes the text itself)", () => {
    const target = pasteTarget();
    handleNativePaste(null, [], { onPasteFiles: target.onPasteFiles });

    expect(target.pastes).toEqual([]);
  });
});

// jsdom's File cannot read its bytes; Node's File and Blob behave as the browser's do here.
function clipboardFile(parts: Array<string | Uint8Array>, name: string, type: string): File {
  return new NodeFile(parts, name, { type }) as unknown as File;
}

interface FakeClipboardData {
  items: Array<{ kind: string; getAsFile: () => File | null }>;
  files: File[];
}

function clipboard(files: File[], text?: string): FakeClipboardData {
  return {
    items: [
      ...(text === undefined ? [] : [{ kind: "string", getAsFile: () => null }]),
      ...files.map((file) => ({ kind: "file", getAsFile: () => file })),
    ],
    files,
  };
}

function dispatchPaste(target: Element, clipboardData: FakeClipboardData): Event {
  const event = new Event("paste", { bubbles: true, cancelable: true });
  Object.defineProperty(event, "clipboardData", { value: clipboardData });
  act(() => {
    target.dispatchEvent(event);
  });
  return event;
}

describe("pasting files on web (browser and desktop)", () => {
  beforeEach(() => {
    vi.stubGlobal("Blob", NodeBlob);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function renderWebInput(onPasteFiles: (items: DroppedItem[]) => void): HTMLElement {
    act(() => {
      root?.render(<WebEditingTextInput multiline onPasteFiles={onPasteFiles} />);
    });
    const input = container?.querySelector("textarea");
    if (!input) throw new Error("Expected the composer textarea");
    return input;
  }

  it("attaches a pasted image as an image and a PDF and a JSON file as uploads", async () => {
    const target = pasteTarget();
    const input = renderWebInput(target.onPasteFiles);

    const event = dispatchPaste(
      input,
      clipboard([
        clipboardFile([new Uint8Array([137, 80, 78, 71])], "shot.png", "image/png"),
        clipboardFile(["%PDF-1.4\n"], "notes.pdf", "application/pdf"),
        clipboardFile(['{"a":1}'], "config.json", "application/json"),
      ]),
    );
    await target.settled();

    expect(event.defaultPrevented).toBe(true);
    expect(target.pastes).toHaveLength(1);
    expect(target.composer.persisted).toEqual([
      { source: "blob", mimeType: "image/png", fileName: "shot.png" },
    ]);
    expect(target.composer.attached).toEqual(["notes.pdf", "config.json"]);
  });

  it("leaves a text paste to the browser and attaches nothing", () => {
    const target = pasteTarget();
    const input = renderWebInput(target.onPasteFiles);

    const event = dispatchPaste(input, clipboard([], "pasted words"));

    expect(event.defaultPrevented).toBe(false);
    expect(target.pastes).toEqual([]);
  });

  it("does not take pasted files when the input has no file handler", () => {
    act(() => {
      root?.render(<WebEditingTextInput multiline />);
    });
    const input = container?.querySelector("textarea");
    if (!input) throw new Error("Expected the composer textarea");

    const event = dispatchPaste(input, clipboard([clipboardFile(["x"], "a.txt", "text/plain")]));

    expect(event.defaultPrevented).toBe(false);
  });
});
