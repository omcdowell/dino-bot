import { useEffect, useRef } from "react";
import type { RefObject } from "react";
import type { SharedValue } from "react-native-reanimated";
import { getDesktopHost } from "@/desktop/host";
import { isWeb } from "@/constants/platform";
import type { DroppedItem, DroppedPathItem, FileDropSink } from "./types";
import { deliverDrop } from "./deliver-drop";
import {
  parseWorkspaceFileDragPayload,
  WORKSPACE_FILE_DRAG_MIME,
} from "@/attachments/workspace-file-drag";

type DesktopDragDropPayload =
  | { type: "enter"; paths: string[] }
  | { type: "over" }
  | { type: "drop"; paths: string[] }
  | { type: "leave" };

interface DesktopDragDropEvent {
  payload: DesktopDragDropPayload;
}

interface UseDropListenersOptions {
  isDragging: SharedValue<boolean>;
  /** Active sink can't accept right now: reject drops without showing acceptance. */
  suppressed: SharedValue<boolean>;
  /** Whether a consumer is mounted: with none, don't advertise or accept drops. */
  hasSink: SharedValue<boolean>;
  /** Stable getter for the currently registered sink. */
  getSink: () => FileDropSink | null;
  disabled: boolean;
}

/**
 * Attaches web/desktop drag-and-drop listeners to the returned element ref. Drag state is
 * written to a shared value (no React renders); dropped files are routed to the active sink.
 */
export function useDropListeners({
  isDragging,
  suppressed,
  hasSink,
  getSink,
  disabled,
}: UseDropListenersOptions): RefObject<HTMLElement | null> {
  const containerRef = useRef<HTMLElement | null>(null);
  const dragCounter = useRef(0);
  const disabledRef = useRef(disabled);
  disabledRef.current = disabled;

  // Clear an in-progress drag when the zone becomes disabled.
  useEffect(() => {
    if (disabled) {
      isDragging.value = false;
      dragCounter.current = 0;
    }
  }, [disabled, isDragging]);

  useEffect(() => {
    if (!isWeb) return;

    let disposed = false;
    let cleanup: (() => void) | undefined;
    let didCleanup = false;

    function runCleanup(unlisten?: () => void | Promise<void>) {
      if (didCleanup) return;
      const cleanupFn = unlisten ?? cleanup;
      if (!cleanupFn) return;
      didCleanup = true;
      try {
        void Promise.resolve(cleanupFn()).catch((error) => {
          console.warn("[useDropListeners] Failed to remove desktop drag-drop listener:", error);
        });
      } catch (error) {
        console.warn("[useDropListeners] Failed to remove desktop drag-drop listener:", error);
      }
    }

    // Desktop drag-drop (Tauri-style) is window-scoped, not element-scoped: with multiple zones
    // mounted, every zone would react to the same drop. Dormant today — current Electron does not
    // expose onDragDropEvent, so the element-scoped HTML5 DOM path below is what actually runs.
    async function setupDesktopDragDrop(): Promise<boolean> {
      const desktopHost = getDesktopHost();
      if (desktopHost === null) {
        return false;
      }

      const desktopWindow = desktopHost.window?.getCurrentWindow?.();
      if (!desktopWindow || typeof desktopWindow.onDragDropEvent !== "function") {
        return false;
      }

      try {
        const unlisten = await desktopWindow.onDragDropEvent((event: DesktopDragDropEvent) => {
          const payload = event.payload;
          if (payload.type === "leave") {
            isDragging.value = false;
            return;
          }

          if (payload.type === "enter" || payload.type === "over") {
            if (!disabledRef.current) {
              isDragging.value = true;
            }
            return;
          }

          // Drop always ends the current drag operation.
          isDragging.value = false;

          const items: DroppedPathItem[] = payload.paths.map((path) => ({
            kind: "desktop-path",
            path,
          }));
          deliverDrop({
            items,
            sink: getSink(),
            blocked: disabledRef.current || suppressed.value,
          });
        });

        if (disposed) {
          runCleanup(unlisten);
          return true;
        }

        cleanup = unlisten;
        return true;
      } catch (error) {
        console.warn("[useDropListeners] Failed to listen for desktop drag-drop:", error);
        return false;
      }
    }

    function setupDomDragDrop() {
      const element = containerRef.current;
      if (!element) {
        return;
      }

      function handleDragEnter(e: DragEvent) {
        e.preventDefault();
        e.stopPropagation();

        if (disabledRef.current) return;

        dragCounter.current++;
        if (suppressed.value || !hasSink.value) return;
        const types = new Set(e.dataTransfer?.types ?? []);
        const acceptsWorkspaceFile =
          types.has(WORKSPACE_FILE_DRAG_MIME) && Boolean(getSink()?.onWorkspaceFile);
        if (types.has("Files") || acceptsWorkspaceFile) {
          isDragging.value = true;
        }
      }

      function handleDragOver(e: DragEvent) {
        e.preventDefault();
        e.stopPropagation();

        if (!e.dataTransfer) return;
        // Only advertise "copy" when the drop would actually be accepted, so the cursor doesn't
        // promise a drop that the handler then discards (suppressed/archived/no consumer mounted).
        const types = new Set(e.dataTransfer.types);
        const acceptsWorkspaceFile =
          types.has(WORKSPACE_FILE_DRAG_MIME) && Boolean(getSink()?.onWorkspaceFile);
        const acceptsDrop = types.has("Files") || acceptsWorkspaceFile;
        const canAccept = acceptsDrop && !disabledRef.current && !suppressed.value && hasSink.value;
        e.dataTransfer.dropEffect = canAccept ? "copy" : "none";
      }

      function handleDragLeave(e: DragEvent) {
        e.preventDefault();
        e.stopPropagation();

        if (disabledRef.current) return;

        dragCounter.current--;
        if (dragCounter.current === 0) {
          isDragging.value = false;
        }
      }

      function handleDrop(e: DragEvent) {
        e.preventDefault();
        e.stopPropagation();

        isDragging.value = false;
        dragCounter.current = 0;

        const blocked = disabledRef.current || suppressed.value;
        const sink = getSink();
        if (blocked || !sink) return;

        const serializedWorkspaceFile = e.dataTransfer?.getData(WORKSPACE_FILE_DRAG_MIME);
        if (serializedWorkspaceFile && sink.onWorkspaceFile) {
          const payload = parseWorkspaceFileDragPayload(serializedWorkspaceFile);
          if (payload) {
            sink.onWorkspaceFile(payload);
          }
        }

        // Images too: the sink attaches them the way it attaches picked images.
        const items: DroppedItem[] = Array.from(e.dataTransfer?.files ?? []).map((file) => ({
          kind: "web-file",
          file,
        }));
        deliverDrop({ items, sink, blocked });
      }

      element.addEventListener("dragenter", handleDragEnter);
      element.addEventListener("dragover", handleDragOver);
      element.addEventListener("dragleave", handleDragLeave);
      element.addEventListener("drop", handleDrop);

      cleanup = () => {
        element.removeEventListener("dragenter", handleDragEnter);
        element.removeEventListener("dragover", handleDragOver);
        element.removeEventListener("dragleave", handleDragLeave);
        element.removeEventListener("drop", handleDrop);
      };
    }

    void (async () => {
      const desktopListenersAttached = await setupDesktopDragDrop();
      if (disposed || desktopListenersAttached) {
        return;
      }
      setupDomDragDrop();
    })();

    return () => {
      disposed = true;
      runCleanup();
    };
  }, [isDragging, suppressed, hasSink, getSink]);

  return containerRef;
}
