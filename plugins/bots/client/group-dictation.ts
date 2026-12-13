/**
 * The Paseo mic in the group composer.
 *
 * Paseo builds from 28 on expose the app's dictation to plugins as `usePluginDictation` and
 * `DictationOverlay` on `@getpaseo/plugin/client/react-native`. Older apps do not have them,
 * so the group screen looks them up on the module at load time and hides the mic when they are
 * missing.
 * No react-native import here, so the helpers run under `tsx --test`.
 */
import type { ComponentType } from "react";

export type DictationStatus = "idle" | "recording" | "uploading" | "failed";

export interface HostDictation {
  ready: boolean;
  unavailableMessage: string | null;
  status: DictationStatus;
  volume: number;
  duration: number;
  isRecording: boolean;
  isProcessing: boolean;
  error: string | null;
  start(): Promise<void>;
  cancel(): Promise<void>;
  /** `send: true` = insert and send; apps from DR2 on report it back with that clip's text. */
  confirm(options?: { send?: boolean }): Promise<void>;
  retry(): Promise<void>;
  discard(): void;
}

export interface DictationOverlayProps {
  volume: number;
  duration: number;
  isRecording: boolean;
  isProcessing: boolean;
  status: DictationStatus;
  errorText?: string;
  onCancel(): void;
  onAccept(): void;
  onAcceptAndSend(): void;
  onRetry?(): void;
  onDiscard?(): void;
  /** A mic beside the spinner while the stopped clip transcribes (apps from DR2 on; older ignore it). */
  onStartAgain?(): void;
}

export interface DictationApi {
  usePluginDictation(options: {
    serverId: string;
    /** The composer; text dictated before a remount lands in the next mount with this key. */
    key?: string;
    /** `meta.send`: that clip was stopped with insert and send. Older apps pass no meta. */
    onTranscript(text: string, meta?: { send: boolean }): void;
    onError?(error: Error): void;
  }): HostDictation;
  DictationOverlay: ComponentType<DictationOverlayProps>;
}

/** The app's dictation, or null on Paseo builds without it (then the mic is hidden). */
export function hostDictation(module: unknown): DictationApi | null {
  if (!module || typeof module !== "object") return null;
  const m = module as Partial<Record<keyof DictationApi, unknown>>;
  if (typeof m.usePluginDictation !== "function") return null;
  const overlay = m.DictationOverlay;
  // A component: a function, or a memo/forwardRef object.
  if (!overlay || (typeof overlay !== "function" && typeof overlay !== "object")) return null;
  return m as unknown as DictationApi;
}

/** The overlay replaces the input from the first sound until the text lands or is discarded. */
export function showsDictationOverlay(status: DictationStatus, isRecording: boolean, isProcessing: boolean): boolean {
  return isRecording || isProcessing || status === "failed";
}

/**
 * Whether a landed transcript should be sent. The app says so per clip (`meta.send`), so a second
 * recording confirmed with plain insert cannot turn the first one's insert and send into an
 * insert. `pending` is the composer-wide flag older apps need, which pass no meta: there one
 * confirm overwrites the other, as before.
 */
export function transcriptSends(meta: { send: boolean } | undefined, pending: { current: boolean }): boolean {
  if (meta) return meta.send;
  // COMPAT(pluginDictationSendMeta): apps before DR2 (Dec 2026) pass no meta; remove after 2027-06-30.
  const send = pending.current;
  pending.current = false;
  return send;
}

/**
 * Put dictated text at the cursor, with one space between it and any word it touches.
 * Returns the new draft and the cursor just after the inserted text.
 */
export function insertDictation(draft: string, cursor: number, spoken: string): { text: string; cursor: number } {
  const words = spoken.trim();
  const at = Math.max(0, Math.min(cursor, draft.length));
  if (!words) return { text: draft, cursor: at };
  const before = draft.slice(0, at);
  const after = draft.slice(at);
  const lead = before && !/\s$/.test(before) ? " " : "";
  const tail = after && !/^\s/.test(after) ? " " : "";
  const insert = lead + words + tail;
  return { text: before + insert + after, cursor: at + lead.length + words.length };
}

/**
 * Composer drafts by group, kept on the JS global so they outlive this bundle. The app
 * re-evaluates the plugin (and so remounts the group screen) after a reconnect on another route
 * or a plugin reload; module state and React state go with it, and a dictation that had just
 * landed in the draft went too. Lost when the app closes, like any unsent draft.
 */
const DRAFTS_KEY = "__dinobotGroupDrafts";

export function keptDrafts(scope: object = globalThis): Map<string, string> {
  const holder = scope as Record<string, unknown>;
  const existing = holder[DRAFTS_KEY];
  if (existing instanceof Map) return existing as Map<string, string>;
  const drafts = new Map<string, string>();
  holder[DRAFTS_KEY] = drafts;
  return drafts;
}

export function keepDraft(groupId: string, text: string, scope: object = globalThis): void {
  const drafts = keptDrafts(scope);
  if (text) drafts.set(groupId, text);
  else drafts.delete(groupId);
}
