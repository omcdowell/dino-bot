import { describe, expect, it, vi } from "vitest";
import {
  applyDictationTranscript,
  receiveDictationTranscript,
  takeDictation,
  computeCanStartDictation,
  handleVoicePressImpl,
  resolveActiveSendBehavior,
  resolveAgentSendBehavior,
  resolveSubmitTurnBehavior,
  resolveWireTurnBehavior,
  type SendBehavior,
  resolveComposerSurfacePresentation,
  runAlternateSendAction,
  runDefaultSendAction,
  runMessageInputKeyboardAction,
  stopRealtimeVoice,
} from "./state";
import { localDictatedFlag } from "../dictated-flag";
import { DEFAULT_CLIENT_SETTINGS } from "@/hooks/use-settings/storage";

const connected = { isConnected: true } as never;
const disconnected = { isConnected: false } as never;

function createDictationKeyboard({ startsRecording }: { startsRecording: boolean }) {
  let isRecording = false;
  const actions: string[] = [];

  return {
    actions,
    pressDictationShortcut: () =>
      runMessageInputKeyboardAction("dictation-toggle", {
        focusInput: () => undefined,
        isDictationRecording: () => isRecording,
        markTranscriptForSend: () => actions.push("send transcript"),
        startDictation: () => {
          actions.push("start");
          isRecording = startsRecording;
        },
        confirmDictation: () => {
          actions.push("confirm");
          isRecording = false;
        },
        cancelDictation: () => undefined,
        toggleRealtimeVoice: () => undefined,
        isRealtimeVoiceActive: false,
        toggleRealtimeVoiceMute: () => undefined,
      }),
  };
}

describe("composer surface presentation", () => {
  it("shows only the input when no voice overlay is active", () => {
    expect(resolveComposerSurfacePresentation(false)).toEqual({
      input: { opacity: 1, pointerEvents: "auto" },
      overlay: { opacity: 0, pointerEvents: "none" },
    });
  });

  it("shows only the voice overlay while voice UI is active", () => {
    expect(resolveComposerSurfacePresentation(true)).toEqual({
      input: { opacity: 0, pointerEvents: "none" },
      overlay: { opacity: 1, pointerEvents: "auto" },
    });
  });
});

describe("computeCanStartDictation", () => {
  it("returns false when socket is disconnected", () => {
    expect(
      computeCanStartDictation({
        client: disconnected,
        isReadyForDictation: true,
        disabled: false,
        dictationUnavailableMessage: null,
      }),
    ).toBe(false);
  });

  it("returns false when isReadyForDictation is explicitly false", () => {
    expect(
      computeCanStartDictation({
        client: connected,
        isReadyForDictation: false,
        disabled: false,
        dictationUnavailableMessage: null,
      }),
    ).toBe(false);
  });

  it("returns true when connected and ready", () => {
    expect(
      computeCanStartDictation({
        client: connected,
        isReadyForDictation: true,
        disabled: false,
        dictationUnavailableMessage: null,
      }),
    ).toBe(true);
  });

  it("falls back to socket connected state when isReadyForDictation is undefined", () => {
    expect(
      computeCanStartDictation({
        client: connected,
        isReadyForDictation: undefined,
        disabled: false,
        dictationUnavailableMessage: null,
      }),
    ).toBe(true);

    expect(
      computeCanStartDictation({
        client: disconnected,
        isReadyForDictation: undefined,
        disabled: false,
        dictationUnavailableMessage: null,
      }),
    ).toBe(false);
  });

  it("returns false when the input is disabled", () => {
    expect(
      computeCanStartDictation({
        client: connected,
        isReadyForDictation: true,
        disabled: true,
        dictationUnavailableMessage: null,
      }),
    ).toBe(false);
  });

  it("returns false when a dictation unavailable message is present", () => {
    expect(
      computeCanStartDictation({
        client: connected,
        isReadyForDictation: true,
        disabled: false,
        dictationUnavailableMessage: "Microphone unavailable",
      }),
    ).toBe(false);
  });

  it("returns false when client is null", () => {
    expect(
      computeCanStartDictation({
        client: null,
        isReadyForDictation: true,
        disabled: false,
        dictationUnavailableMessage: null,
      }),
    ).toBe(false);
  });
});

describe("dictation keyboard behavior", () => {
  it("starts dictation again after the previous dictation finishes", () => {
    const keyboard = createDictationKeyboard({ startsRecording: true });

    keyboard.pressDictationShortcut();
    keyboard.pressDictationShortcut();
    keyboard.pressDictationShortcut();

    expect(keyboard.actions).toEqual(["start", "send transcript", "confirm", "start"]);
  });

  it("can retry when starting dictation does not enter the recording state", () => {
    const keyboard = createDictationKeyboard({ startsRecording: false });

    keyboard.pressDictationShortcut();
    keyboard.pressDictationShortcut();

    expect(keyboard.actions).toEqual(["start", "start"]);
  });
});

describe("takeDictation", () => {
  const payload = { text: "hi", attachments: [], cwd: "/repo" };

  it("marks the next message dictated once, then clears", () => {
    const flag = localDictatedFlag();
    flag.mark();
    expect(takeDictation(payload, flag)).toEqual({ ...payload, dictated: true });
    expect(flag.isDictated()).toBe(false);
    expect(takeDictation(payload, flag)).toBe(payload);
  });

  it("leaves a typed message unchanged", () => {
    expect(takeDictation(payload, localDictatedFlag())).toBe(payload);
  });
});

describe("DM1 direct chat: receiveDictationTranscript", () => {
  const base = {
    value: "",
    defaultSendBehavior: "interrupt" as const,
    isAgentRunning: false,
    onQueue: undefined,
    attachments: [],
    cwd: "/repo",
  };

  it("an insert-and-send transcript goes out dictated", () => {
    const flag = localDictatedFlag();
    const sent: unknown[] = [];
    receiveDictationTranscript("spoken", flag, {
      ...base,
      autoSend: true,
      replaceText: () => undefined,
      onSubmit: (payload) => sent.push(takeDictation(payload, flag)),
    });
    expect(sent).toEqual([{ text: "spoken", attachments: [], cwd: "/repo", dictated: true }]);
    expect(flag.isDictated()).toBe(false);
  });

  it("an inserted transcript (sent later by the user) goes out dictated", () => {
    const flag = localDictatedFlag();
    let text = "";
    receiveDictationTranscript("spoken", flag, {
      ...base,
      autoSend: false,
      replaceText: (next) => {
        text = next;
      },
      onSubmit: () => undefined,
    });
    expect(text).toBe("spoken");
    expect(takeDictation({ text, attachments: [], cwd: "/repo" }, flag).dictated).toBe(true);
  });

  it("an empty transcript marks nothing", () => {
    const flag = localDictatedFlag();
    receiveDictationTranscript("", flag, {
      ...base,
      autoSend: false,
      replaceText: () => undefined,
      onSubmit: () => undefined,
    });
    expect(flag.isDictated()).toBe(false);
  });
});

describe("dictation transcript behavior", () => {
  it("publishes an auto-sent transcript to the composer before submitting it", () => {
    const actions: string[] = [];

    applyDictationTranscript("spoken prompt", {
      value: "typed context",
      defaultSendBehavior: "interrupt",
      isAgentRunning: false,
      onQueue: undefined,
      replaceText: (text) => actions.push(`replace:${text}`),
      onSubmit: (payload) => actions.push(`submit:${payload.text}`),
      attachments: [],
      cwd: "/repo",
      autoSend: true,
    });

    expect(actions).toEqual([
      "replace:typed context spoken prompt",
      "submit:typed context spoken prompt",
    ]);
  });
});

describe("composer send behavior", () => {
  it("sends immediately when queue mode cannot advance past a permission", () => {
    expect(resolveActiveSendBehavior("queue", true)).toBe("interrupt");
    expect(resolveActiveSendBehavior("queue", false)).toBe("queue");
    expect(resolveActiveSendBehavior("interrupt", true)).toBe("interrupt");
  });

  function actions() {
    const calls: string[] = [];
    return {
      calls,
      handleSendMessage: () => calls.push("send"),
      handleQueueMessage: () => calls.push("queue"),
      onQueue: () => undefined,
    };
  }

  it("uses Enter to interrupt and Mod+Enter to queue when interrupt is selected", () => {
    const defaultAction = actions();
    runDefaultSendAction({
      defaultSendBehavior: "interrupt",
      isAgentRunning: true,
      onQueue: defaultAction.onQueue,
      handleSendMessage: defaultAction.handleSendMessage,
      handleQueueMessage: defaultAction.handleQueueMessage,
    });

    const alternateAction = actions();
    runAlternateSendAction({
      defaultSendBehavior: "interrupt",
      isAgentRunning: true,
      onQueue: alternateAction.onQueue,
      handleSendMessage: alternateAction.handleSendMessage,
      handleQueueMessage: alternateAction.handleQueueMessage,
    });

    expect(defaultAction.calls).toEqual(["send"]);
    expect(alternateAction.calls).toEqual(["queue"]);
  });

  it("uses Enter to queue and Mod+Enter to submit when queue is selected", () => {
    const defaultAction = actions();
    runDefaultSendAction({
      defaultSendBehavior: "queue",
      isAgentRunning: true,
      onQueue: defaultAction.onQueue,
      handleSendMessage: defaultAction.handleSendMessage,
      handleQueueMessage: defaultAction.handleQueueMessage,
    });

    const alternateAction = actions();
    runAlternateSendAction({
      defaultSendBehavior: "queue",
      isAgentRunning: true,
      onQueue: alternateAction.onQueue,
      handleSendMessage: alternateAction.handleSendMessage,
      handleQueueMessage: alternateAction.handleQueueMessage,
    });

    expect(defaultAction.calls).toEqual(["queue"]);
    expect(alternateAction.calls).toEqual(["send"]);
  });
});

describe("stopRealtimeVoice", () => {
  it("keeps voice mode active when the running agent refuses cancellation", async () => {
    const cancellationError = new Error("active run cancellation was not acknowledged");
    const cancelAgent = vi.fn().mockRejectedValue(cancellationError);
    const stopVoice = vi.fn().mockResolvedValue(undefined);

    await expect(
      stopRealtimeVoice({
        voice: { stopVoice },
        isRealtimeVoiceForCurrentAgent: true,
        isAgentRunning: true,
        client: { cancelAgent },
        voiceAgentId: "agent-1",
      }),
    ).rejects.toBe(cancellationError);

    expect(stopVoice).not.toHaveBeenCalled();
  });

  it("stops voice mode after the running agent acknowledges cancellation", async () => {
    const calls: string[] = [];

    await stopRealtimeVoice({
      voice: {
        stopVoice: async () => {
          calls.push("stop voice");
        },
      },
      isRealtimeVoiceForCurrentAgent: true,
      isAgentRunning: true,
      client: {
        cancelAgent: async () => {
          calls.push("cancel agent");
        },
      },
      voiceAgentId: "agent-1",
    });

    expect(calls).toEqual(["cancel agent", "stop voice"]);
  });
});

describe("per-agent send behaviour", () => {
  it("lets the paseo.send-behavior label override the setting", () => {
    expect(resolveAgentSendBehavior("interrupt", "queue")).toBe("queue");
    expect(resolveAgentSendBehavior("queue", "interrupt")).toBe("interrupt");
    expect(resolveAgentSendBehavior("interrupt", undefined)).toBe("interrupt");
    expect(resolveAgentSendBehavior("queue", "bogus")).toBe("queue");
  });

  it("a steer label does not make plain Send steer", () => {
    expect(resolveAgentSendBehavior("queue", "steer")).toBe("queue");
  });
});

// Product ruling, 10 Dec: plain Send while the bot works queues (its own turn after this one); only
// "Send now" steers. Steering is never the default.
describe("plain Send queues; only Send now steers", () => {
  const defaults = DEFAULT_CLIENT_SETTINGS.sendBehavior;

  function sendActions(defaultSendBehavior: SendBehavior, isAgentRunning: boolean) {
    const calls: string[] = [];
    const ctx = {
      defaultSendBehavior,
      isAgentRunning,
      onQueue: () => calls.push("onQueue"),
      handleSendMessage: () => calls.push("send"),
      handleQueueMessage: () => calls.push("queue"),
    };
    return { calls, ctx };
  }

  it("plain Send mid-turn queues with the default settings", () => {
    const { calls, ctx } = sendActions(defaults, true);
    runDefaultSendAction(ctx);
    expect(calls).toEqual(["queue"]);
  });

  it("a dictation sent mid-turn queues with the default settings", () => {
    const queued: string[] = [];
    const submitted: string[] = [];
    applyDictationTranscript("spoken", {
      value: "",
      defaultSendBehavior: defaults,
      isAgentRunning: true,
      onQueue: (payload) => queued.push(payload.text),
      onSubmit: (payload) => submitted.push(payload.text),
      replaceText: () => undefined,
      attachments: [],
      cwd: "/repo",
      autoSend: true,
    });
    expect({ queued, submitted }).toEqual({ queued: ["spoken"], submitted: [] });
  });

  it("a plain Send goes to the daemon as queue, whatever the app knows of the turn", () => {
    // Also offline or before the host handshake (J4): the mode is decided here, not guessed
    // from a turn state that may be stale by the time the outbox drains.
    expect(resolveSubmitTurnBehavior({ sendBehavior: defaults, sendNow: false })).toBe("queue");
  });

  it("Send now mid-turn steers", () => {
    const { calls, ctx } = sendActions(defaults, true);
    runAlternateSendAction(ctx);
    expect(calls).toEqual(["send"]);
    expect(resolveSubmitTurnBehavior({ sendBehavior: defaults, sendNow: true })).toBe("steer");
  });

  it("an idle agent's plain Send goes at once (the daemon starts a queue message now)", () => {
    const { calls, ctx } = sendActions(defaults, false);
    runDefaultSendAction(ctx);
    expect(calls).toEqual(["send"]);
    expect(resolveSubmitTurnBehavior({ sendBehavior: defaults, sendNow: false })).toBe("queue");
  });

  it("the interrupt setting interrupts, also on the forced path", () => {
    expect(resolveSubmitTurnBehavior({ sendBehavior: "interrupt", sendNow: false })).toBe(
      "interrupt",
    );
    expect(resolveSubmitTurnBehavior({ sendBehavior: "interrupt", sendNow: true })).toBe(
      "interrupt",
    );
  });

  it("only a daemon without agentMessageQueue gets queue as steer", () => {
    expect(resolveWireTurnBehavior("queue", true)).toBe("queue");
    expect(resolveWireTurnBehavior("queue", false)).toBe("steer");
    expect(resolveWireTurnBehavior("steer", true)).toBe("steer");
    expect(resolveWireTurnBehavior("interrupt", false)).toBe("interrupt");
  });
});

describe("handleVoicePressImpl", () => {
  const ctx = (isDictating: boolean) => ({
    isRealtimeVoiceForCurrentAgent: false,
    voice: null,
    isDictating,
    confirmDictation: vi.fn(),
    startDictationIfAvailable: vi.fn(async () => {}),
  });

  it("a tap on the mic while recording keeps the dictation (confirm, not cancel)", async () => {
    const recording = ctx(true);
    await handleVoicePressImpl(recording);
    expect(recording.confirmDictation).toHaveBeenCalledTimes(1);
    expect(recording.startDictationIfAvailable).not.toHaveBeenCalled();
  });

  it("a tap on the mic while idle starts a dictation", async () => {
    const idle = ctx(false);
    await handleVoicePressImpl(idle);
    expect(idle.startDictationIfAvailable).toHaveBeenCalledTimes(1);
    expect(idle.confirmDictation).not.toHaveBeenCalled();
  });
});
