import { i18n } from "@/i18n/i18next";

export type DictationStatus = "idle" | "recording" | "uploading" | "failed";

export interface UseDictationOptions {
  client: import("@getpaseo/client/internal/daemon-client").DaemonClient | null;
  /** The host that transcribes; the dictation vault retries on it when it comes back online. */
  serverId: string;
  /**
   * The composer the text belongs to (`agent:<serverId>:<agentId>`, `plugin:<serverId>:<key>`).
   * A dictation outlives the screen: if it unmounts mid-dictation, the text lands in the next
   * mount with the same target.
   */
  target: string;
  /**
   * `send`: this clip was stopped with "insert and send" (`confirmDictation({ send: true })`).
   * Carried per clip, so a later clip's confirm never changes what an earlier one does. False for
   * text that lands after a remount or a retry: the user sees it before it goes out.
   */
  onTranscript: (text: string, meta: { requestId: string; send: boolean }) => void;
  onPartialTranscript?: (text: string, meta: { requestId: string }) => void;
  onError?: (error: Error) => void;
  onPermanentFailure?: (error: Error, context: { requestId: string }) => void;
  /** The host can take a recording now (connected, dictation ready). */
  canStart?: () => boolean;
  /**
   * The composer itself takes input (not disabled), whatever the host's state. Mid-reconnect,
   * when canStart is false for want of the link, a press still records if this holds.
   */
  composerEnabled?: () => boolean;
  canConfirm?: () => boolean;
  enableDuration?: boolean;
  /** Keep the mic open this long after confirm (default DICTATION_STOP_TAIL_MS). */
  stopTailMs?: number;
}

export interface UseDictationResult {
  isRecording: boolean;
  isRecordingActive: () => boolean;
  isProcessing: boolean;
  partialTranscript: string;
  volume: number;
  duration: number;
  error: string | null;
  status: DictationStatus;
  startDictation: () => Promise<void>;
  cancelDictation: () => Promise<void>;
  /** Stop and transcribe; `send: true` asks for this clip's text to be sent once it lands. */
  confirmDictation: (options?: { send?: boolean }) => Promise<void>;
  retryFailedDictation: () => Promise<void>;
  discardFailedDictation: () => void;
  reset: () => void;
}

export const DURATION_TICK_MS = 1000;
/**
 * Confirm keeps capturing this long before stopping the mic. People tap stop while the last word
 * is still being said, and the audio already in the capture pipeline (one native tap buffer, mic
 * events not yet delivered to JS) is dropped the moment capture stops. Parakeet garbles a last
 * word that loses 300 ms ("logout" -> "login", "message" -> "mess"); trailing room noise costs
 * nothing.
 */
export const DICTATION_STOP_TAIL_MS = 400;
export const PCM_DICTATION_FORMAT = "audio/pcm;rate=16000;bits=16";

export const toError = (error: unknown): Error => {
  if (error instanceof Error) {
    return error;
  }
  if (typeof error === "string" && error.trim().length > 0) {
    return new Error(error);
  }
  return new Error(i18n.t("common.errors.unexpectedDictationError"));
};

/**
 * The client lost its link and is getting it back (liveness teardown, network change): not
 * connected now, but not gone for good either (disposed, or stopped on an auth failure). A clip
 * stopped now finishes once the link is back (DictationStreamSender.finish), and a new one
 * records into the vault meanwhile, so neither waits for the reconnect.
 */
export function isDaemonLinkRecovering(
  client: Pick<
    import("@getpaseo/client/internal/daemon-client").DaemonClient,
    "getConnectionState" | "authFailureReason"
  > | null,
): boolean {
  if (!client) return false;
  const status = client.getConnectionState().status;
  if (status === "connecting") return true;
  return status === "disconnected" && client.authFailureReason === null;
}

export type InterruptedDictationOutcome = "finalize" | "keep-for-retry" | "discard";

/**
 * A call, Siri or an alarm took the mic in the middle of a dictation. Stop, and keep what was
 * said before it: transcribe it now when the daemon is reachable, otherwise hold the audio for
 * the existing retry. Only a dictation with no audio yet is simply dropped.
 */
export function resolveInterruptedDictation(input: {
  hasCapturedAudio: boolean;
  canFinalize: boolean;
}): InterruptedDictationOutcome {
  if (!input.hasCapturedAudio) {
    return "discard";
  }
  return input.canFinalize ? "finalize" : "keep-for-retry";
}

export const DICTATION_INTERRUPTED_MESSAGE = "Dictation was interrupted by another audio source.";

export const DICTATION_HOST_OFFLINE_MESSAGE =
  "Can't start dictation: the app is not connected to the host.";
export const DICTATION_NOT_READY_MESSAGE =
  "Dictation isn't ready on this host yet. Try again in a moment.";

export type DictationStartGate = { kind: "start" } | { kind: "blocked"; message: string | null };

/**
 * The gate for a press on the mic. Never a silent drop (DR4): a press while the link recovers
 * (host restart, network change, liveness teardown) records at once into the vault, and the clip
 * streams under its own id once the link is back (the DR3 path a held clip already takes). A
 * press the host cannot take says why. Only a disabled composer, whose mic is greyed out, says
 * nothing.
 */
export function resolveDictationStart(input: {
  canStart: (() => boolean) | undefined;
  composerEnabled: (() => boolean) | undefined;
  client: Pick<
    import("@getpaseo/client/internal/daemon-client").DaemonClient,
    "getConnectionState" | "authFailureReason" | "isConnected"
  > | null;
}): DictationStartGate {
  if (input.composerEnabled && !input.composerEnabled()) return { kind: "blocked", message: null };
  if (input.canStart ? input.canStart() : true) return { kind: "start" };
  if (isDaemonLinkRecovering(input.client)) return { kind: "start" };
  return {
    kind: "blocked",
    message: input.client?.isConnected
      ? DICTATION_NOT_READY_MESSAGE
      : DICTATION_HOST_OFFLINE_MESSAGE,
  };
}
