import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";

import {
  DICTATION_AUDIO_LOST_MESSAGE,
  DICTATION_NOTHING_RECORDED_MESSAGE,
  DictationNoSpeechError,
  dictationVault,
  type DictationJob,
} from "@/dictation/dictation-vault";
import { useDictationAudioSource } from "@/hooks/use-dictation-audio-source";
import { generateMessageId } from "@/types/stream";
import { AttemptGuard } from "@/utils/attempt-guard";
import {
  DICTATION_INTERRUPTED_MESSAGE,
  DICTATION_STOP_TAIL_MS,
  DURATION_TICK_MS,
  isDaemonLinkRecovering,
  resolveDictationStart,
  resolveInterruptedDictation,
  toError,
  type DictationStatus,
  type UseDictationOptions,
  type UseDictationResult,
} from "./use-dictation.shared";

/**
 * The mic, the recording bar's state and the text, for one composer. The dictation itself (audio,
 * stream, transcript) belongs to the app-wide dictation vault, keyed by `target`: when this
 * composer unmounts mid-dictation the vault finishes it, and the text lands in the next mount of
 * the same target. Only cancel and discard throw captured audio away.
 */
export function useDictation(options: UseDictationOptions): UseDictationResult {
  const { t } = useTranslation();
  const {
    client,
    serverId,
    target,
    onTranscript,
    onPartialTranscript,
    onError,
    onPermanentFailure,
    canStart,
    composerEnabled,
    canConfirm,
    enableDuration = false,
    stopTailMs = DICTATION_STOP_TAIL_MS,
  } = options;
  const vault = dictationVault;

  const [isRecording, setIsRecording] = useState(false);
  const [isProcessing, setIsProcessing] = useState(false);
  const [partialTranscript, setPartialTranscript] = useState("");
  const [duration, setDuration] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [status, setStatus] = useState<DictationStatus>("idle");
  const latestPartialTranscriptRef = useRef("");

  const onTranscriptRef = useRef(onTranscript);
  useEffect(() => {
    onTranscriptRef.current = onTranscript;
  }, [onTranscript]);

  const onPartialTranscriptRef = useRef(onPartialTranscript);
  useEffect(() => {
    onPartialTranscriptRef.current = onPartialTranscript;
  }, [onPartialTranscript]);

  const onErrorRef = useRef(onError);
  useEffect(() => {
    onErrorRef.current = onError;
  }, [onError]);

  const onPermanentFailureRef = useRef(onPermanentFailure);
  useEffect(() => {
    onPermanentFailureRef.current = onPermanentFailure;
  }, [onPermanentFailure]);

  const isRecordingRef = useRef(isRecording);
  useEffect(() => {
    isRecordingRef.current = isRecording;
  }, [isRecording]);
  const isRecordingActive = useCallback(() => isRecordingRef.current, []);

  const isProcessingRef = useRef(isProcessing);
  useEffect(() => {
    isProcessingRef.current = isProcessing;
  }, [isProcessing]);

  const durationIntervalRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const attemptGuardRef = useRef(new AttemptGuard());
  const actionGateRef = useRef<{ starting: boolean; confirming: boolean; cancelling: boolean }>({
    starting: false,
    confirming: false,
    cancelling: false,
  });

  /** The dictation this composer shows, borrowed from the vault. */
  const jobRef = useRef<DictationJob | null>(null);
  /** Dictations whose finish this composer awaits: it delivers that text itself. */
  const awaitingFinishRef = useRef(new Set<DictationJob>());
  /**
   * Stopped dictations still being transcribed after a new one started here (value: the live
   * partial at hand-off, the fallback text if the daemon hears no speech). Still delivered here.
   */
  const backgroundJobsRef = useRef(new Map<DictationJob, string>());
  /** Texts land in the order their dictations were stopped, whichever transcribes first. */
  const deliveryChainRef = useRef<Promise<void>>(Promise.resolve());
  /** Clips stopped with "insert and send": the intent belongs to the clip, not the composer. */
  const sendOnDeliveryRef = useRef(new WeakSet<DictationJob>());
  const unmountedRef = useRef(false);

  const clientRef = useRef(client);
  useEffect(() => {
    clientRef.current = client;
    const job = jobRef.current;
    if (job) vault.setClient(job.record.dictationId, client);
  }, [client, vault]);

  const stopDurationTracking = useCallback(() => {
    if (durationIntervalRef.current) {
      clearInterval(durationIntervalRef.current);
      durationIntervalRef.current = null;
    }
  }, []);

  const startDurationTracking = useCallback(() => {
    if (!enableDuration) {
      return;
    }
    if (durationIntervalRef.current) {
      return;
    }
    durationIntervalRef.current = setInterval(() => {
      setDuration((prev) => prev + 1);
    }, DURATION_TICK_MS);
  }, [enableDuration]);

  useEffect(() => {
    if (!enableDuration) {
      stopDurationTracking();
      setDuration(0);
    }
  }, [enableDuration, stopDurationTracking]);

  const reportError = useCallback(
    (err: unknown, context?: string) => {
      const normalized = toError(err);
      if (normalized.name === "AttemptCancelledError") {
        return;
      }
      if (context) {
        console.error(`[useDictation] ${context}`, normalized);
      } else {
        console.error("[useDictation]", normalized);
      }
      setError(normalized.message);
      onErrorRef.current?.(normalized);
    },
    [setError],
  );

  const clearStreamingState = useCallback(() => {
    jobRef.current = null;
    latestPartialTranscriptRef.current = "";
    setPartialTranscript("");
  }, []);

  const startNewStream = useCallback(async (reason: string) => {
    await jobRef.current?.sender.restartStream(reason);
  }, []);

  useEffect(() => {
    if (!client) {
      return;
    }
    return client.subscribeConnectionStatus((next) => {
      if (next.status !== "connected") {
        return;
      }
      if (!isRecordingRef.current) {
        return;
      }
      void startNewStream("reconnect").catch((err) => {
        reportError(err, "Failed to restart dictation stream after reconnect");
      });
    });
  }, [client, reportError, startNewStream]);

  useEffect(() => {
    if (!client) {
      return;
    }
    return client.on("dictation_stream_partial", (message) => {
      if (message.type !== "dictation_stream_partial") {
        return;
      }
      const activeDictationId = jobRef.current?.sender.getDictationId();
      if (!activeDictationId) {
        return;
      }
      if (message.payload.dictationId !== activeDictationId) {
        return;
      }
      const next = message.payload.text ?? "";
      latestPartialTranscriptRef.current = next;
      setPartialTranscript(next);
      onPartialTranscriptRef.current?.(next, { requestId: generateMessageId() });
    });
  }, [client]);

  /** Hand the text to the composer, then let the vault forget the dictation. */
  const deliver = useCallback(
    (job: DictationJob, text: string, requestId: string) => {
      const shown = jobRef.current === job;
      const send = sendOnDeliveryRef.current.has(job);
      sendOnDeliveryRef.current.delete(job);
      // A background dictation lands while another one is on screen: leave that one's state be.
      if (shown || !jobRef.current) {
        setIsProcessing(false);
        isProcessingRef.current = false;
        setDuration(0);
        setStatus("idle");
        setError(null);
      }

      const transcriptText =
        text.trim().length > 0 || !shown ? text.trim() : latestPartialTranscriptRef.current.trim();
      if (shown) clearStreamingState();
      vault.release(job.record.dictationId);

      if (!transcriptText) {
        return;
      }
      onTranscriptRef.current?.(transcriptText, { requestId, send });
    },
    [clearStreamingState, vault],
  );

  const handleDictationFailure = useCallback(
    (failure: unknown) => {
      const normalized = toError(failure);
      const failureId = generateMessageId();
      stopDurationTracking();
      setIsProcessing(false);
      isProcessingRef.current = false;
      isRecordingRef.current = false;
      setIsRecording(false);

      const job = jobRef.current;
      // A failed clip comes back through retry as plain text, never sent unseen.
      if (job) sendOnDeliveryRef.current.delete(job);
      if (job?.sender.hasSegments()) {
        setStatus("failed");
        onPermanentFailureRef.current?.(normalized, { requestId: failureId });
      } else {
        if (job) vault.discard(job.record.dictationId);
        clearStreamingState();
        setStatus("idle");
      }

      reportError(normalized, "Failed to complete dictation");
    },
    [clearStreamingState, reportError, stopDurationTracking, vault],
  );

  /** Wait for a finish this composer did not start (adopted after a remount, or a vault retry). */
  const followFinish = useCallback(
    (job: DictationJob) => {
      setIsProcessing(true);
      isProcessingRef.current = true;
      setStatus("uploading");
      setError(null);
      const dictationId = job.record.dictationId;
      void vault.finish(dictationId).then(
        (text) => {
          if (unmountedRef.current || jobRef.current !== job) return;
          deliver(job, text, generateMessageId());
          return undefined;
        },
        (err) => {
          if (unmountedRef.current || jobRef.current !== job) return;
          setIsProcessing(false);
          isProcessingRef.current = false;
          setStatus("failed");
          setError(toError(err).message);
        },
      );
    },
    [deliver, vault],
  );

  /**
   * Pick up what the vault holds for this composer: text from a dictation whose screen went
   * away, an unfinished one to show (spinner or retry), or word of one the app could not keep.
   */
  const syncFromVaultOnce = useCallback(() => {
    const lost = vault.takeLostNotice(target);
    if (lost) onErrorRef.current?.(new Error(DICTATION_AUDIO_LOST_MESSAGE));

    for (let job = vault.claimable(target); job; job = vault.claimable(target)) {
      deliver(job, job.record.text ?? "", generateMessageId());
    }

    const current = jobRef.current;
    if (current) {
      // A retry the vault started on its own (host back online) for the dictation shown here.
      if (awaitingFinishRef.current.has(current) || isRecordingRef.current) return;
      const state = vault.get(current.record.dictationId)?.record.state;
      if (state === "transcribing" && !isProcessingRef.current) followFinish(current);
      return;
    }
    if (actionGateRef.current.starting) return;
    const adopted = vault.adoptable(target);
    if (!adopted) return;
    vault.attach(adopted.record.dictationId);
    jobRef.current = adopted;
    vault.setClient(adopted.record.dictationId, clientRef.current);
    if (adopted.record.state === "transcribing") {
      followFinish(adopted);
      return;
    }
    setIsProcessing(false);
    isProcessingRef.current = false;
    setStatus("failed");
    setError(adopted.record.error ?? null);
  }, [deliver, followFinish, target, vault]);

  // Delivering releases the dictation, which notifies again: run once more instead of nesting.
  const syncingRef = useRef(false);
  const syncAgainRef = useRef(false);
  const syncFromVault = useCallback(() => {
    if (unmountedRef.current) return;
    if (syncingRef.current) {
      syncAgainRef.current = true;
      return;
    }
    syncingRef.current = true;
    try {
      do {
        syncAgainRef.current = false;
        syncFromVaultOnce();
      } while (syncAgainRef.current && !unmountedRef.current);
    } finally {
      syncingRef.current = false;
    }
  }, [syncFromVaultOnce]);

  useEffect(() => {
    unmountedRef.current = false;
    syncFromVault();
    return vault.subscribe(syncFromVault);
  }, [syncFromVault, vault]);

  // Set below, once confirm/cancel exist; the audio source only needs a stable entry point.
  const onAudioInterruptionRef = useRef<() => void>(() => undefined);
  const audio = useDictationAudioSource({
    onAudioSegment: (audioData) => {
      jobRef.current?.sender.enqueueSegment(audioData);
    },
    onError: (err) => {
      onErrorRef.current?.(err);
    },
    onInterruption: () => {
      onAudioInterruptionRef.current();
    },
  });
  const audioStopRef = useRef(audio.stop);
  useEffect(() => {
    audioStopRef.current = audio.stop;
  }, [audio.stop]);

  const startDictation = useCallback(async () => {
    if (
      actionGateRef.current.starting ||
      actionGateRef.current.confirming ||
      actionGateRef.current.cancelling
    ) {
      return;
    }
    if (isRecordingRef.current) {
      return;
    }
    const previous = jobRef.current;
    // The one shown is only being transcribed: it finishes in the background, the mic is free.
    const handOff = previous !== null && awaitingFinishRef.current.has(previous);
    if (previous && !handOff) {
      return;
    }
    const gate = resolveDictationStart({ canStart, composerEnabled, client: clientRef.current });
    if (gate.kind === "blocked") {
      if (gate.message) reportError(new Error(gate.message), "Dictation could not start");
      return;
    }

    actionGateRef.current.starting = true;
    if (previous && handOff) {
      backgroundJobsRef.current.set(previous, latestPartialTranscriptRef.current.trim());
      jobRef.current = null;
      isProcessingRef.current = false;
    }
    setError(null);
    setPartialTranscript("");
    latestPartialTranscriptRef.current = "";
    setDuration(0);
    setIsProcessing(false);
    setStatus("recording");

    let job: DictationJob | null = null;
    try {
      // COMPAT(dictationOpus): Opus (~2 KB/s) only for a daemon that decodes it and a device
      // that encodes it; otherwise PCM16 (32 KB/s), which every daemon reads. Offline at start
      // means the daemon is unknown, so PCM.
      const format = audio.prepareFormat(client?.supportsDictationOpus?.() === true);
      job = vault.begin({ serverId, target, format, client });
      jobRef.current = job;
      await audio.start();
      isRecordingRef.current = true;
      setIsRecording(true);
      if (enableDuration) {
        startDurationTracking();
      }
      // Pressed mid-reconnect: the audio goes into the vault, and the connection listener above
      // starts the stream when the link is back (isRecordingRef is already set for it).
      if (client?.isConnected) {
        await startNewStream("start").catch((err: unknown) => {
          // The link dropped while the stream started (a held socket fails its waiters when the
          // liveness check gives up): the audio goes on into the vault, and the stream starts
          // on the reconnect or at Stop. Any other start failure ends the recording.
          if (!isDaemonLinkRecovering(clientRef.current)) throw err;
          console.warn("[useDictation] Link lost while the stream started; still recording", err);
        });
      }
    } catch (err) {
      await audio.stop({ discard: true }).catch(() => undefined);
      stopDurationTracking();
      isRecordingRef.current = false;
      setIsRecording(false);
      setStatus("idle");
      if (job) vault.discard(job.record.dictationId);
      clearStreamingState();
      reportError(err, "Failed to start dictation");
    } finally {
      actionGateRef.current.starting = false;
    }
  }, [
    audio,
    canStart,
    clearStreamingState,
    client,
    composerEnabled,
    enableDuration,
    reportError,
    serverId,
    startDurationTracking,
    startNewStream,
    stopDurationTracking,
    target,
    vault,
  ]);

  const cancelDictation = useCallback(async () => {
    attemptGuardRef.current.cancel();
    if (actionGateRef.current.cancelling) {
      return;
    }
    if (!isRecordingRef.current && !isProcessingRef.current) {
      return;
    }
    actionGateRef.current.cancelling = true;
    stopDurationTracking();
    setDuration(0);
    setError(null);

    try {
      const job = jobRef.current;
      if (job) vault.discard(job.record.dictationId);
      await audio.stop({ discard: true });
    } catch (err) {
      reportError(err, "Failed to cancel dictation");
    } finally {
      isRecordingRef.current = false;
      setIsRecording(false);
      setIsProcessing(false);
      isProcessingRef.current = false;
      if (jobRef.current) awaitingFinishRef.current.delete(jobRef.current);
      setStatus("idle");
      clearStreamingState();
      actionGateRef.current.cancelling = false;
    }
  }, [audio, clearStreamingState, reportError, stopDurationTracking, vault]);

  /**
   * A dictation finishing in the background failed. Nothing else shown: show it with retry.
   * Another one is on screen: the vault keeps it, and this composer adopts it once free.
   */
  const failBackgroundDictation = useCallback(
    (job: DictationJob, failure: unknown) => {
      const normalized = toError(failure);
      sendOnDeliveryRef.current.delete(job);
      if (unmountedRef.current) return;
      if (jobRef.current || isRecordingRef.current || actionGateRef.current.starting) {
        vault.detach(job.record.dictationId);
        console.error("[useDictation] Earlier dictation failed; kept for retry", normalized);
        return;
      }
      jobRef.current = job;
      setIsProcessing(false);
      isProcessingRef.current = false;
      setStatus("failed");
      onPermanentFailureRef.current?.(normalized, { requestId: generateMessageId() });
      reportError(normalized, "Failed to complete dictation");
    },
    [reportError, vault],
  );

  /** Transcribe the dictation shown here and deliver its text (the vault keeps it if we go). */
  const finishShownDictation = useCallback(
    async (attemptId: number) => {
      const job = jobRef.current;
      if (!job) return;
      if (!job.sender.hasSegments()) {
        // No audio reached us at all (mic gave nothing): nothing to keep, but say so.
        deliver(job, "", generateMessageId());
        reportError(new Error(DICTATION_NOTHING_RECORDED_MESSAGE), "Dictation recorded nothing");
        return;
      }
      awaitingFinishRef.current.add(job);
      const finishing = vault.finish(job.record.dictationId, clientRef.current).catch((err) => {
        // No final text, but the live partial heard words: those are the user's dictation.
        const background = backgroundJobsRef.current.get(job);
        const partial = background ?? latestPartialTranscriptRef.current.trim();
        if (!(err instanceof DictationNoSpeechError) || !partial) throw err;
        return partial;
      });
      // Wait for the dictations stopped before this one: their texts go in first.
      const turn = deliveryChainRef.current.then(() => finishing);
      deliveryChainRef.current = turn.then(
        () => undefined,
        () => undefined,
      );
      let transcriptText: string;
      try {
        transcriptText = await turn;
      } catch (err) {
        if (!backgroundJobsRef.current.delete(job)) throw err;
        failBackgroundDictation(job, err);
        return;
      } finally {
        awaitingFinishRef.current.delete(job);
      }
      if (backgroundJobsRef.current.delete(job)) {
        // Unmounted: the vault keeps the text for the next mount of this target.
        if (unmountedRef.current) return;
        deliver(job, transcriptText, generateMessageId());
        return;
      }
      attemptGuardRef.current.assertCurrent(attemptId);
      if (jobRef.current !== job) return;
      deliver(job, transcriptText, generateMessageId());
    },
    [deliver, failBackgroundDictation, reportError, vault],
  );

  /** Stop may finish the clip: on a live link, or on one coming back (the finish waits for it). */
  const canFinalize = useCallback(
    () => (canConfirm ? canConfirm() : true) || isDaemonLinkRecovering(clientRef.current),
    [canConfirm],
  );

  /** withTail: false when the mic is already gone (interruption), so there is nothing to wait for. */
  const finishRecording = useCallback(
    async (withTail: boolean, send: boolean) => {
      if (actionGateRef.current.confirming) {
        return;
      }
      if (!isRecordingRef.current || isProcessingRef.current) {
        return;
      }
      if (!canFinalize()) {
        return;
      }

      actionGateRef.current.confirming = true;
      setError(null);
      stopDurationTracking();
      setIsProcessing(true);
      isProcessingRef.current = true;

      const attemptId = attemptGuardRef.current.next();
      const job = jobRef.current;
      if (job && send) sendOnDeliveryRef.current.add(job);
      else if (job) sendOnDeliveryRef.current.delete(job);

      try {
        if (withTail && stopTailMs > 0) {
          // Still capturing: the end of the last word and the audio in flight reach the sender.
          await new Promise((resolve) => setTimeout(resolve, stopTailMs));
          attemptGuardRef.current.assertCurrent(attemptId);
        }
        await audio.stop();
        attemptGuardRef.current.assertCurrent(attemptId);

        setStatus("uploading");
        isRecordingRef.current = false;
        setIsRecording(false);
        // The mic is free: a new dictation may start while this one is transcribed.
        actionGateRef.current.confirming = false;

        await finishShownDictation(attemptId);
      } catch (err) {
        if (err instanceof Error && err.name === "AttemptCancelledError") {
          return;
        }
        handleDictationFailure(err);
      } finally {
        actionGateRef.current.confirming = false;
      }
    },
    [
      audio,
      canFinalize,
      finishShownDictation,
      handleDictationFailure,
      stopDurationTracking,
      stopTailMs,
    ],
  );
  const confirmDictation = useCallback(
    (confirmOptions?: { send?: boolean }) => finishRecording(true, confirmOptions?.send === true),
    [finishRecording],
  );

  const stopAfterInterruption = useCallback(async () => {
    if (!isRecordingRef.current || isProcessingRef.current) {
      return;
    }
    if (actionGateRef.current.confirming || actionGateRef.current.cancelling) {
      return;
    }
    const outcome = resolveInterruptedDictation({
      hasCapturedAudio: jobRef.current?.sender.hasSegments() ?? false,
      canFinalize: canFinalize(),
    });
    if (outcome === "discard") {
      await cancelDictation();
      return;
    }
    if (outcome === "finalize") {
      await finishRecording(false, false);
      return;
    }
    // Daemon unreachable: stop, keep the captured audio and offer the usual retry.
    stopDurationTracking();
    await audio.stop().catch(() => undefined);
    const job = jobRef.current;
    if (job) vault.markFailed(job.record.dictationId, DICTATION_INTERRUPTED_MESSAGE);
    handleDictationFailure(new Error(DICTATION_INTERRUPTED_MESSAGE));
  }, [
    audio,
    canFinalize,
    cancelDictation,
    finishRecording,
    handleDictationFailure,
    stopDurationTracking,
    vault,
  ]);
  useEffect(() => {
    onAudioInterruptionRef.current = () => {
      void stopAfterInterruption().catch((err) => {
        reportError(err, "Failed to stop dictation after an audio interruption");
      });
    };
  }, [reportError, stopAfterInterruption]);

  const retryFailedDictation = useCallback(async () => {
    if (!jobRef.current?.sender.hasSegments()) {
      return;
    }
    setError(null);
    setStatus("uploading");
    setIsProcessing(true);
    isProcessingRef.current = true;
    const attemptId = attemptGuardRef.current.next();

    try {
      if (!clientRef.current?.isConnected) {
        throw new Error(t("common.errors.daemonClientDisconnected"));
      }
      await finishShownDictation(attemptId);
    } catch (err) {
      if (err instanceof Error && err.name === "AttemptCancelledError") {
        return;
      }
      handleDictationFailure(err);
    }
  }, [finishShownDictation, handleDictationFailure, t]);

  const discardFailedDictation = useCallback(() => {
    const job = jobRef.current;
    if (job) vault.discard(job.record.dictationId);
    setIsProcessing(false);
    isProcessingRef.current = false;
    setDuration(0);
    setStatus("idle");
    setError(null);
    clearStreamingState();
  }, [clearStreamingState, vault]);

  const reset = useCallback(() => {
    const job = jobRef.current;
    if (job) vault.discard(job.record.dictationId);
    setIsRecording(false);
    isRecordingRef.current = false;
    setIsProcessing(false);
    isProcessingRef.current = false;
    stopDurationTracking();
    setDuration(0);
    setError(null);
    setStatus("idle");
    clearStreamingState();
  }, [clearStreamingState, stopDurationTracking, vault]);

  // Unmount (navigation, a plugin reload, a route switch remounting the screen): the mic stops
  // and the dictation goes back to the vault, which finishes it and keeps the text for the next
  // mount of this target. Never a silent drop.
  useEffect(() => {
    const attemptGuard = attemptGuardRef.current;
    const audioStop = audioStopRef;
    const backgroundJobs = backgroundJobsRef.current;
    return () => {
      unmountedRef.current = true;
      attemptGuard.cancel();
      stopDurationTracking();
      const job = jobRef.current;
      const background = [...backgroundJobs.keys()];
      void audioStop
        .current()
        .catch(() => undefined)
        .finally(() => {
          if (job) vault.detach(job.record.dictationId);
          for (const earlier of background) vault.detach(earlier.record.dictationId);
        });
    };
  }, [stopDurationTracking, vault]);

  return {
    isRecording,
    isRecordingActive,
    isProcessing,
    partialTranscript,
    volume: audio.volume,
    duration,
    error,
    status,
    startDictation,
    cancelDictation,
    confirmDictation,
    retryFailedDictation,
    discardFailedDictation,
    reset,
  };
}

export type {
  DictationStatus,
  UseDictationOptions,
  UseDictationResult,
} from "./use-dictation.shared";
