import { describe, expect, it } from "vitest";
import type { SessionOutboundMessage } from "@getpaseo/protocol/messages";
import {
  DICTATION_KEPT_FOR_RETRY_MESSAGE,
  DictationVault,
  type DictationRecord,
  type DictationVaultStorage,
} from "./dictation-vault";
import { indexedDB as fakeIndexedDb } from "fake-indexeddb";
import {
  createIndexedDbDictationAudioDisk,
  createMemoryDictationAudioDisk,
  type DictationAudioDisk,
} from "./dictation-audio-disk";
import type { DictationStreamClient } from "./dictation-stream-sender";

const PCM = "audio/pcm;rate=16000;bits=16";

/** A daemon that acks every chunk and transcribes on finish. */
class FakeDaemon {
  isConnected = true;
  starts: { dictationId: string; resume: boolean }[] = [];
  finishes: { dictationId: string; finalSeq: number }[] = [];
  private readonly listeners = new Set<(message: SessionOutboundMessage) => void>();

  supportsDictationOpus(): boolean {
    return false;
  }
  async startDictationStream(dictationId: string, _format: string, options?: { resume?: boolean }) {
    this.starts.push({ dictationId, resume: options?.resume === true });
    return { dictationId, ackSeq: -1, resumed: false };
  }
  sendDictationStreamChunk(dictationId: string, seq: number): void {
    for (const listener of this.listeners) {
      listener({
        type: "dictation_stream_ack",
        payload: { dictationId, ackSeq: seq },
      } as SessionOutboundMessage);
    }
  }
  async finishDictationStream(dictationId: string, finalSeq: number) {
    this.finishes.push({ dictationId, finalSeq });
    return { dictationId, text: "said before the app closed" };
  }
  cancelDictationStream(): void {}
  subscribeRawMessages(handler: (message: SessionOutboundMessage) => void): () => void {
    this.listeners.add(handler);
    return () => this.listeners.delete(handler);
  }
}

function memoryStorage(): DictationVaultStorage & { records: DictationRecord[] } {
  return {
    records: [],
    async loadRecords() {
      return this.records.map((record) => ({ ...record }));
    },
    async saveRecords(records) {
      this.records = records.map((record) => ({ ...record }));
    },
  };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

/** One run of the app: a fresh vault over the same saved records and audio directory. */
function appRun(
  storage: DictationVaultStorage,
  audio: DictationAudioDisk,
  daemon: FakeDaemon | null,
) {
  const vault = new DictationVault();
  vault.configure({
    storage,
    audio,
    getClient: () => daemon as unknown as DictationStreamClient | null,
  });
  return vault;
}

/**
 * DS2 gap 4: web kept no dictation audio across a reload (the disk was a no-op), so a tab reloaded
 * mid-dictation lost the words. The web disk is IndexedDB now.
 */
describe("web: dictation audio in IndexedDB", () => {
  it("a reload keeps the recording, and the next page transcribes it on the same dictationId", async () => {
    const storage = memoryStorage();
    const before = createIndexedDbDictationAudioDisk(fakeIndexedDb, "dictation-reload-test");
    const first = appRun(storage, before, null);
    const job = first.begin({
      serverId: "host-1",
      target: "plugin:host-1:bots:group:g1",
      format: PCM,
      client: null,
    });
    job.sender.enqueueSegment("AAAA");
    job.sender.enqueueSegment("BBBB");
    await first.checkpoint(); // the tab was hidden (reload, close), then the page went away

    // The next page load: a new IndexedDB connection over the same database.
    const after = createIndexedDbDictationAudioDisk(fakeIndexedDb, "dictation-reload-test");
    expect(await after.load(job.record.dictationId)).toEqual(["AAAA", "BBBB"]);
    const daemon = new FakeDaemon();
    const second = appRun(storage, after, daemon);
    await second.hydrate();
    expect(second.adoptable("plugin:host-1:bots:group:g1")?.record.state).toBe("failed");
    second.hostOnline("host-1");
    await settle();
    await settle();
    expect(daemon.finishes).toEqual([{ dictationId: job.record.dictationId, finalSeq: 1 }]);
    expect(second.claimable("plugin:host-1:bots:group:g1")?.record.text).toBe(
      "said before the app closed",
    );
  });

  it("save, load, remove", async () => {
    const disk = createIndexedDbDictationAudioDisk(fakeIndexedDb, "dictation-disk-test");
    expect(disk.available).toBe(true);
    expect(await disk.load("d1")).toBeNull();
    await disk.save("d1", ["A", "B"]);
    await disk.save("d1", ["A", "B", "C"]);
    expect(await disk.load("d1")).toEqual(["A", "B", "C"]);
    await disk.remove("d1");
    expect(await disk.load("d1")).toBeNull();
  });
});

describe("DictationVault across an app kill", () => {
  it("keeps a recording the app was killed in, and transcribes it on the same dictationId", async () => {
    const storage = memoryStorage();
    const audio = createMemoryDictationAudioDisk();
    const first = appRun(storage, audio, null);
    const job = first.begin({
      serverId: "host-1",
      target: "agent:host-1:a1",
      format: PCM,
      client: null,
    });
    job.sender.enqueueSegment("AAAA");
    job.sender.enqueueSegment("BBBB");
    await first.checkpoint(); // the app went to the background, then was killed
    await settle();

    const daemon = new FakeDaemon();
    const second = appRun(storage, audio, daemon);
    await second.hydrate();
    const kept = second.adoptable("agent:host-1:a1");
    expect(kept?.record).toMatchObject({
      dictationId: job.record.dictationId,
      state: "failed",
      error: DICTATION_KEPT_FOR_RETRY_MESSAGE,
    });

    second.hostOnline("host-1");
    await settle();
    await settle();
    expect(daemon.starts).toEqual([{ dictationId: job.record.dictationId, resume: true }]);
    expect(daemon.finishes).toEqual([{ dictationId: job.record.dictationId, finalSeq: 1 }]);
    expect(second.claimable("agent:host-1:a1")?.record.text).toBe("said before the app closed");
  });

  it("keeps transcribed text nobody received yet", async () => {
    const storage = memoryStorage();
    const audio = createMemoryDictationAudioDisk();
    const daemon = new FakeDaemon();
    const first = appRun(storage, audio, daemon);
    const job = first.begin({
      serverId: "host-1",
      target: "plugin:host-1:group:g1",
      format: PCM,
      client: daemon as unknown as DictationStreamClient,
    });
    job.sender.enqueueSegment("AAAA");
    first.detach(job.record.dictationId); // the screen went away mid-recording
    await settle();
    await settle();

    const second = appRun(storage, audio, null);
    await second.hydrate();
    expect(second.claimable("plugin:host-1:group:g1")?.record.text).toBe(
      "said before the app closed",
    );
  });

  it("tells the next screen when the app died before the audio was saved", async () => {
    const storage = memoryStorage();
    const audio = createMemoryDictationAudioDisk();
    const first = appRun(storage, audio, null);
    const job = first.begin({
      serverId: "host-1",
      target: "agent:host-1:a1",
      format: PCM,
      client: null,
    });
    job.sender.enqueueSegment("AAAA"); // killed before any checkpoint
    await settle();

    const second = appRun(storage, audio, null);
    await second.hydrate();
    expect(second.adoptable("agent:host-1:a1")).toBeNull();
    expect(second.takeLostNotice("agent:host-1:a1")?.dictationId).toBe(job.record.dictationId);
    expect(second.takeLostNotice("agent:host-1:a1")).toBeNull();
    expect(storage.records).toEqual([]);
  });

  it("forgets a discarded dictation and its audio", async () => {
    const storage = memoryStorage();
    const audio = createMemoryDictationAudioDisk();
    const vault = appRun(storage, audio, null);
    const job = vault.begin({
      serverId: "host-1",
      target: "agent:host-1:a1",
      format: PCM,
      client: null,
    });
    job.sender.enqueueSegment("AAAA");
    await vault.checkpoint();
    vault.discard(job.record.dictationId);
    await settle();
    expect(storage.records).toEqual([]);
    expect(audio.files.size).toBe(0);
  });
});
