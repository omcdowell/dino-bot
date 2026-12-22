import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdirSync, rmSync } from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";

import { afterAll, beforeAll, expect, test } from "vitest";

import { DaemonClient } from "../test-utils/daemon-client.js";
import { createTestPaseoDaemon, type TestPaseoDaemon } from "../test-utils/paseo-daemon.js";

// Dictation through the OpenAI cloud STT fallback, against a local stand-in for
// the OpenAI multipart transcription endpoint. Also checks that a request from
// an app that still has voice mode gets the normal unknown-request answer.

const TMP = path.resolve(".test-tmp-openai-dictation");
const MOCK_TRANSCRIPT = "dictated through the cloud fallback";

interface RecordedTranscription {
  path: string;
  contentType: string;
  authorization: string;
  body: Buffer;
}

const transcriptionRequests: RecordedTranscription[] = [];
let mockOpenAi: Server;
let daemon: TestPaseoDaemon;
let previousTmpdir: string | undefined;

function readBody(req: IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

async function answerMockOpenAi(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const body = await readBody(req);
  if (req.method === "POST" && req.url === "/v1/audio/transcriptions") {
    transcriptionRequests.push({
      path: req.url,
      contentType: req.headers["content-type"] ?? "",
      authorization: req.headers.authorization ?? "",
      body,
    });
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ text: MOCK_TRANSCRIPT }));
    return;
  }
  res.writeHead(404, { "content-type": "application/json" });
  res.end(JSON.stringify({ error: { message: "not found" } }));
}

async function startMockOpenAi(): Promise<Server> {
  const server = createServer((req, res) => {
    void answerMockOpenAi(req, res);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return server;
}

/** One second of a 440 Hz tone, 16 kHz mono PCM16. */
function tonePcm16(): Buffer {
  const sampleRate = 16000;
  const pcm = Buffer.alloc(sampleRate * 2);
  for (let i = 0; i < sampleRate; i += 1) {
    pcm.writeInt16LE(Math.round(Math.sin((2 * Math.PI * 440 * i) / sampleRate) * 8000), i * 2);
  }
  return pcm;
}

function dictationReady(client: DaemonClient): boolean {
  return client.getLastServerInfoMessage()?.capabilities?.voice?.dictation.enabled === true;
}

/** Resolves once the daemon says dictation is ready (its speech runtime has reconciled). */
function waitForDictationReady(client: DaemonClient): Promise<void> {
  if (dictationReady(client)) return Promise.resolve();
  return new Promise((resolve) => {
    const unsubscribe = client.subscribeRawMessages(() => {
      if (dictationReady(client)) {
        unsubscribe();
        resolve();
      }
    });
  });
}

function newClient(): DaemonClient {
  return new DaemonClient({
    url: `ws://127.0.0.1:${daemon.port}/ws`,
    clientId: `cid-openai-dictation-${randomUUID()}`,
    clientType: "cli",
  });
}

/** The client's frame writer, which skips the schema check that would refuse a removed request. */
interface RawFrameWriter {
  sendJsonMessage(envelopeType: string, messageType: string, message: unknown): void;
}

beforeAll(async () => {
  rmSync(TMP, { recursive: true, force: true });
  const homeRoot = path.join(TMP, "home");
  const staticDir = path.join(TMP, "static");
  const tmpdir = path.join(TMP, "tmp");
  mkdirSync(homeRoot, { recursive: true });
  mkdirSync(staticDir, { recursive: true });
  mkdirSync(tmpdir, { recursive: true });
  // The OpenAI STT writes its upload to os.tmpdir(); keep it inside the test folder.
  previousTmpdir = process.env.TMPDIR;
  process.env.TMPDIR = tmpdir;

  mockOpenAi = await startMockOpenAi();
  const mockPort = (mockOpenAi.address() as AddressInfo).port;
  daemon = await createTestPaseoDaemon({
    paseoHomeRoot: homeRoot,
    staticDir,
    dictationFinalTimeoutMs: 10_000,
    openai: { stt: { apiKey: "sk-test-mock", baseUrl: `http://127.0.0.1:${mockPort}/v1` } },
    speech: {
      providers: {
        dictationStt: { provider: "openai", explicit: true },
        voiceTurnDetection: { provider: "local", explicit: true, enabled: false },
        voiceStt: { provider: "local", explicit: true, enabled: false },
        voiceTts: { provider: "local", explicit: true, enabled: false },
      },
    },
  });
}, 60_000);

afterAll(async () => {
  await daemon?.close();
  await new Promise<void>((resolve) =>
    mockOpenAi ? mockOpenAi.close(() => resolve()) : resolve(),
  );
  if (previousTmpdir === undefined) delete process.env.TMPDIR;
  else process.env.TMPDIR = previousTmpdir;
  rmSync(TMP, { recursive: true, force: true });
}, 60_000);

test("dictation round trip through the OpenAI STT fallback", async () => {
  const client = newClient();
  try {
    await client.connect();
    await waitForDictationReady(client);

    const dictationId = `dict-${randomUUID()}`;
    const format = "audio/pcm;rate=16000;bits=16";
    await client.startDictationStream(dictationId, format);
    const pcm = tonePcm16();
    const chunkBytes = 3200;
    let seq = 0;
    for (let offset = 0; offset < pcm.length; offset += chunkBytes) {
      const chunk = pcm.subarray(offset, Math.min(pcm.length, offset + chunkBytes));
      client.sendDictationStreamChunk(dictationId, seq, chunk.toString("base64"), format);
      seq += 1;
    }
    const result = await client.finishDictationStream(dictationId, seq - 1);

    expect(result.dictationId).toBe(dictationId);
    expect(result.text).toContain(MOCK_TRANSCRIPT);

    expect(transcriptionRequests.length).toBeGreaterThan(0);
    const request = transcriptionRequests[0];
    expect(request.authorization).toBe("Bearer sk-test-mock");
    expect(request.contentType).toMatch(/^multipart\/form-data; boundary=/);
    const body = request.body.toString("latin1");
    expect(body).toMatch(/name="model"\r\n\r\nwhisper-1\r\n/);
    expect(body).toMatch(/name="file"; filename="audio-[^"]+\.wav"/);
    expect(body).toContain("RIFF");
    expect(body).toContain("WAVE");
  } finally {
    await client.close();
  }
}, 60_000);

test("an old app's voice mode request gets the unknown-request answer", async () => {
  const client = newClient();
  try {
    await client.connect();
    const requestId = `voice-${randomUUID()}`;
    const answer = new Promise<unknown>((resolve) => {
      const unsubscribe = client.subscribeRawMessages((message) => {
        if (message.type === "rpc_error" && message.payload.requestId === requestId) {
          unsubscribe();
          resolve(message.payload);
        }
      });
    });
    // What apps before the voice-mode cut sent to turn voice mode on.
    (client as unknown as RawFrameWriter).sendJsonMessage("session", "set_voice_mode", {
      type: "session",
      message: { type: "set_voice_mode", enabled: true, agentId: "agent-1", requestId },
    });

    await expect(answer).resolves.toMatchObject({
      requestId,
      requestType: "set_voice_mode",
      code: "unknown_schema",
    });
    // The connection keeps working after the rejected request.
    await expect(client.fetchAgents()).resolves.toBeDefined();
  } finally {
    await client.close();
  }
}, 60_000);
