import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import type { ActiveTurnBehavior } from "@getpaseo/protocol/messages";
import type { MessagePayload } from "@/composer/types";
import type { DictatedFlag } from "@/composer/dictated-flag";
import type { MessageInputKeyboardActionKind } from "@/keyboard/actions";

/** What a plain Send does while the agent works: queue (default) or interrupt. Never steer:
 * only "Send now" steers. */
export type SendBehavior = Exclude<ActiveTurnBehavior, "steer">;

/**
 * Hands the composer's "some of this was dictated" flag to the message being sent, and clears it:
 * the next message starts undictated. Returns the payload unchanged when nothing was dictated.
 */
export function takeDictation(payload: MessagePayload, dictated: DictatedFlag): MessagePayload {
  const wasDictated = dictated.isDictated();
  if (wasDictated) dictated.clear();
  return wasDictated ? { ...payload, dictated: true } : payload;
}

/** Agent label that overrides the send-behaviour setting for one agent (e.g. bot chats queue). */
export const SEND_BEHAVIOR_LABEL = "paseo.send-behavior";

export function resolveAgentSendBehavior(
  sendBehavior: SendBehavior,
  label: string | undefined,
): SendBehavior {
  return label === "queue" || label === "interrupt" ? label : sendBehavior;
}

/**
 * Turn behaviour for a message sent from the composer. One explicit mode, decided here and carried
 * to the daemon unchanged (also through the outbox, however late it drains):
 * - "interrupt" setting: interrupt;
 * - "Send now" (queue setting, the alternate send while the agent works: `sendNow`): steer;
 * - otherwise queue: the daemon starts it at once when the agent is idle, and holds it as its
 *   own turn when a turn is running (also one that started while the message was offline).
 */
export function resolveSubmitTurnBehavior(input: {
  sendBehavior: SendBehavior;
  sendNow: boolean;
}): ActiveTurnBehavior {
  if (input.sendBehavior === "interrupt") return "interrupt";
  if (input.sendNow) return "steer";
  return "queue";
}

/**
 * The mode on the wire. Daemons without agentMessageQueue reject "queue"; they get today's
 * steer instead (with no turn running it starts a normal turn).
 */
// COMPAT(agentMessageQueue): added in v0.11.2, remove with that gate after 2027-04-10.
export function resolveWireTurnBehavior(
  behavior: ActiveTurnBehavior,
  daemonQueue: boolean,
): ActiveTurnBehavior {
  return behavior === "queue" && !daemonQueue ? "steer" : behavior;
}

export function resolveActiveSendBehavior(
  sendBehavior: SendBehavior,
  hasPendingPermission: boolean,
): SendBehavior {
  return sendBehavior === "queue" && hasPendingPermission ? "interrupt" : sendBehavior;
}

interface ComposerSurfaceState {
  opacity: 0 | 1;
  pointerEvents: "auto" | "none";
}

export interface ComposerSurfacePresentation {
  input: ComposerSurfaceState;
  overlay: ComposerSurfaceState;
}

const INPUT_PRESENTATION: ComposerSurfacePresentation = {
  input: { opacity: 1, pointerEvents: "auto" },
  overlay: { opacity: 0, pointerEvents: "none" },
};

const OVERLAY_PRESENTATION: ComposerSurfacePresentation = {
  input: { opacity: 0, pointerEvents: "none" },
  overlay: { opacity: 1, pointerEvents: "auto" },
};

export function resolveComposerSurfacePresentation(
  showOverlay: boolean,
): ComposerSurfacePresentation {
  return showOverlay ? OVERLAY_PRESENTATION : INPUT_PRESENTATION;
}

interface StopRealtimeVoiceContext {
  voice: { stopVoice: () => Promise<unknown> } | null | undefined;
  isRealtimeVoiceForCurrentAgent: boolean;
  isAgentRunning: boolean;
  client: { cancelAgent: (agentId: string) => Promise<unknown> } | null;
  voiceAgentId: string | undefined;
}

interface SendActionContext {
  defaultSendBehavior: SendBehavior;
  isAgentRunning: boolean;
  onQueue: ((payload: MessagePayload) => void) | undefined;
  handleSendMessage: () => void;
  handleQueueMessage: () => void;
}

interface DictationTranscriptContext {
  value: string;
  defaultSendBehavior: SendBehavior;
  isAgentRunning: boolean;
  onQueue: ((payload: MessagePayload) => void) | undefined;
  onSubmit: (payload: MessagePayload) => void;
  replaceText: (text: string) => void;
  attachments: MessagePayload["attachments"];
  cwd: string;
  autoSend: boolean;
}

export function applyDictationTranscript(text: string, ctx: DictationTranscriptContext): void {
  if (!text) return;
  const shouldPad = ctx.value.length > 0 && !/\s$/.test(ctx.value);
  const nextValue = `${ctx.value}${shouldPad ? " " : ""}${text}`;

  if (!ctx.autoSend) {
    ctx.replaceText(nextValue);
    return;
  }

  ctx.replaceText(nextValue);

  if (ctx.defaultSendBehavior === "queue" && ctx.isAgentRunning && ctx.onQueue) {
    ctx.onQueue({ text: nextValue, attachments: ctx.attachments, cwd: ctx.cwd });
    ctx.replaceText("");
    return;
  }

  ctx.onSubmit({
    text: nextValue,
    attachments: ctx.attachments,
    cwd: ctx.cwd,
    forceSend: ctx.isAgentRunning || undefined,
  });
}

/**
 * Dictated text arrives (this mount's dictation, or one the vault finished for this composer
 * after a remount): the composer's flag is set first, then the text lands, and an "insert and
 * send" goes out marked.
 */
export function receiveDictationTranscript(
  text: string,
  dictated: DictatedFlag,
  ctx: DictationTranscriptContext,
): void {
  if (!text) return;
  dictated.mark();
  applyDictationTranscript(text, ctx);
}

interface MessageInputKeyboardActions {
  focusInput: () => void;
  isDictationRecording: () => boolean;
  markTranscriptForSend: () => void;
  confirmDictation: () => void | Promise<void>;
  cancelDictation: () => void | Promise<void>;
  startDictation: () => void | Promise<void>;
  toggleRealtimeVoice: () => void;
  isRealtimeVoiceActive: boolean;
  toggleRealtimeVoiceMute: () => void;
}

export function computeCanStartDictation(input: {
  client: DaemonClient | null;
  isReadyForDictation: boolean | undefined;
  disabled: boolean;
  dictationUnavailableMessage: string | null | undefined;
}): boolean {
  const socketConnected = input.client?.isConnected ?? false;
  const readyForDictation = input.isReadyForDictation ?? socketConnected;
  return (
    socketConnected && readyForDictation && !input.disabled && !input.dictationUnavailableMessage
  );
}

export function runDefaultSendAction(ctx: SendActionContext): void {
  if (ctx.defaultSendBehavior === "queue" && ctx.isAgentRunning && ctx.onQueue) {
    ctx.handleQueueMessage();
    return;
  }
  ctx.handleSendMessage();
}

export function runAlternateSendAction(ctx: SendActionContext): void {
  if (ctx.defaultSendBehavior === "queue") {
    ctx.handleSendMessage();
    return;
  }
  if (ctx.isAgentRunning && ctx.onQueue) {
    ctx.handleQueueMessage();
  }
}

export function runMessageInputKeyboardAction(
  action: MessageInputKeyboardActionKind,
  actions: MessageInputKeyboardActions,
): boolean {
  if (action === "focus") {
    actions.focusInput();
    return true;
  }
  if (action === "send" || action === "dictation-confirm") {
    if (actions.isDictationRecording()) {
      actions.markTranscriptForSend();
      void actions.confirmDictation();
      return true;
    }
    return false;
  }
  if (action === "voice-toggle") {
    actions.toggleRealtimeVoice();
    return true;
  }
  if (action === "voice-mute-toggle") {
    if (actions.isRealtimeVoiceActive) {
      actions.toggleRealtimeVoiceMute();
    }
    return true;
  }
  if (action === "dictation-cancel") {
    if (actions.isDictationRecording()) {
      void actions.cancelDictation();
      return true;
    }
    return false;
  }
  if (action === "dictation-toggle") {
    if (actions.isDictationRecording()) {
      actions.markTranscriptForSend();
      void actions.confirmDictation();
    } else {
      void actions.startDictation();
    }
    return true;
  }
  return false;
}

export async function stopRealtimeVoice(ctx: StopRealtimeVoiceContext): Promise<void> {
  if (!ctx.voice || !ctx.isRealtimeVoiceForCurrentAgent) return;

  if (ctx.isAgentRunning) {
    if (!ctx.client || !ctx.voiceAgentId) {
      throw new Error("Cannot stop the running voice agent while the host is unavailable");
    }
    await ctx.client.cancelAgent(ctx.voiceAgentId);
  }

  await ctx.voice.stopVoice();
}

export interface VoicePressContext {
  isRealtimeVoiceForCurrentAgent: boolean;
  voice: { toggleMute: () => void } | null | undefined;
  isDictating: boolean;
  confirmDictation: () => Promise<void> | void;
  startDictationIfAvailable: () => Promise<void>;
}

export async function handleVoicePressImpl(ctx: VoicePressContext): Promise<void> {
  if (ctx.isRealtimeVoiceForCurrentAgent && ctx.voice) {
    ctx.voice.toggleMute();
    return;
  }
  if (ctx.isDictating) {
    // Tapping the mic again stops the recording and puts the text in the composer (not sent),
    // like the confirm button. It used to cancel, which threw away everything said so far.
    await ctx.confirmDictation();
    return;
  }
  await ctx.startDictationIfAvailable();
}

/** The host and composer a dictation belongs to; its text comes back to this composer after a remount. */
export function agentDictationKey(
  serverId: string | null | undefined,
  agentId: string | null | undefined,
): { serverId: string; target: string } {
  const host = serverId ?? "";
  return { serverId: host, target: `agent:${host}:${agentId ?? ""}` };
}
