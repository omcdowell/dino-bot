import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pino from "pino";

import type { StreamingTranscriptionSession } from "../../speech-provider.js";
import { getLocalSpeechModelDir, type LocalSttModelId } from "./models.js";
import {
  probeSherpaCuda,
  resolveSttExecutionProvider,
  selectParakeetModel,
  SherpaOfflineRecognizerEngine,
  type SherpaExecutionProvider,
} from "./sherpa/sherpa-offline-recognizer.js";
import { SherpaParakeetRealtimeTranscriptionSession } from "./sherpa/sherpa-parakeet-realtime-session.js";
import type {
  LocalSpeechWorkerConfig,
  LocalSpeechWorkerRequest,
  LocalSpeechWorkerToParentMessage,
} from "./worker-protocol.js";
import { workerBytesToBuffer } from "./worker-bytes.js";

process.title = "Paseo Voice";

type LocalSttEngine = SherpaOfflineRecognizerEngine;

const logger = pino({
  level: process.env.PASEO_LOG_LEVEL ?? "info",
}).child({ module: "speech", component: "local-worker" });

const sttEngines = new Map<string, LocalSttEngine>();
const sessions = new Map<string, StreamingTranscriptionSession>();
const unsubscribeBySessionId = new Map<string, Array<() => void>>();
let ipcClosing = false;

function sendToParent(message: LocalSpeechWorkerToParentMessage): void {
  if (ipcClosing || !process.connected || !process.send) {
    return;
  }
  try {
    process.send(message, (error) => {
      if (error) {
        ipcClosing = true;
      }
    });
  } catch {
    ipcClosing = true;
  }
}

function sttEngineKey(config: LocalSpeechWorkerConfig, modelId: LocalSttModelId): string {
  return `${config.modelsDir}:${modelId}`;
}

// Resolved once per worker so the CUDA probe runs (and any fallback is logged) only once.
let sttExecutionProvider: SherpaExecutionProvider | null = null;

// The CUDA probe loads a small ONNX model on the GPU. It uses the Silero VAD model shipped in
// sherpa/assets (voice mode's turn detector once; dictation keeps it only for this probe), or the
// copy an older daemon put in the models folder.
function cudaProbeModelPath(modelsDir: string): string {
  const copied = path.join(modelsDir, "silero-vad", "silero_vad.onnx");
  return existsSync(copied)
    ? copied
    : fileURLToPath(new URL("./sherpa/assets/silero_vad.onnx", import.meta.url));
}

function getSttExecutionProvider(config: LocalSpeechWorkerConfig): SherpaExecutionProvider {
  if (!sttExecutionProvider) {
    sttExecutionProvider = resolveSttExecutionProvider({
      env: process.env,
      probeCuda: () => probeSherpaCuda({ probeModelPath: cudaProbeModelPath(config.modelsDir) }),
      logger,
    });
  }
  return sttExecutionProvider;
}

function getSttEngine(config: LocalSpeechWorkerConfig): LocalSttEngine {
  const modelId = config.dictationSttModel as LocalSttModelId;
  const key = sttEngineKey(config, modelId);
  const existing = sttEngines.get(key);
  if (existing) {
    return existing;
  }
  const modelDir = getLocalSpeechModelDir(config.modelsDir, modelId);
  const selection = selectParakeetModel({
    modelDir,
    provider: getSttExecutionProvider(config),
    logger,
  });
  const created = new SherpaOfflineRecognizerEngine(
    {
      model: selection.model,
      cpuFallbackModel: selection.cpuFallbackModel,
      numThreads: 2,
      provider: selection.provider,
      debug: 0,
    },
    logger,
  );
  sttEngines.set(key, created);
  return created;
}

function cleanupSession(sessionId: string): void {
  const unsubscribe = unsubscribeBySessionId.get(sessionId);
  if (unsubscribe) {
    for (const fn of unsubscribe) {
      try {
        fn();
      } catch {
        // ignore
      }
    }
  }
  unsubscribeBySessionId.delete(sessionId);
  const session = sessions.get(sessionId);
  sessions.delete(sessionId);
  try {
    session?.close();
  } catch {
    // ignore
  }
}

function trackTranscriptionSession(
  sessionId: string,
  session: StreamingTranscriptionSession,
): void {
  session.on("committed", (payload) => {
    sendToParent({ type: "session.committed", sessionId, payload });
  });
  session.on("transcript", (payload) => {
    sendToParent({ type: "session.transcript", sessionId, payload });
  });
  session.on("error", (err) => {
    sendToParent({
      type: "session.error",
      sessionId,
      error: err instanceof Error ? err.message : String(err),
    });
  });
  unsubscribeBySessionId.set(sessionId, []);
}

async function createSession(
  message: Extract<LocalSpeechWorkerRequest, { type: "session.create" }>,
) {
  cleanupSession(message.sessionId);
  const engine = getSttEngine(message.config);
  const session = new SherpaParakeetRealtimeTranscriptionSession({ engine });
  trackTranscriptionSession(message.sessionId, session);
  await session.connect();
  sessions.set(message.sessionId, session);
  return {
    requiredSampleRate: session.requiredSampleRate,
    managesSegments: session.managesSegments === true,
  };
}

function sendOk(requestId: string, result?: unknown): void {
  sendToParent({ type: "response", requestId, ok: true, result });
}

type LocalSpeechWorkerSessionRequest = Extract<
  LocalSpeechWorkerRequest,
  {
    type: "session.append" | "session.commit" | "session.clear" | "session.close";
  }
>;

function handleSessionRequest(message: LocalSpeechWorkerSessionRequest): void {
  if (message.type === "session.close") {
    cleanupSession(message.sessionId);
    sendOk(message.requestId);
    return;
  }

  const session = sessions.get(message.sessionId);
  switch (message.type) {
    case "session.append":
      session?.appendPcm16(workerBytesToBuffer(message.audio));
      break;
    case "session.commit":
      session?.commit();
      break;
    case "session.clear":
      session?.clear();
      break;
  }
  sendOk(message.requestId);
}

async function handleRequest(message: LocalSpeechWorkerRequest): Promise<void> {
  if (message.type === "session.create") {
    const result = await createSession(message);
    sendOk(message.requestId, result);
    return;
  }

  handleSessionRequest(message);
}

process.on("message", (message: LocalSpeechWorkerRequest) => {
  void handleRequest(message).catch((error: unknown) => {
    sendToParent({
      type: "response",
      requestId: message.requestId,
      ok: false,
      error: error instanceof Error ? error.message : "Local speech worker request failed",
    });
  });
});

process.once("disconnect", () => {
  ipcClosing = true;
  for (const sessionId of Array.from(sessions.keys())) {
    cleanupSession(sessionId);
  }
  for (const engine of sttEngines.values()) {
    engine.free();
  }
});
