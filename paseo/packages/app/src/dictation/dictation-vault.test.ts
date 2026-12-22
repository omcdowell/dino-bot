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

  /** Raw-message subscriptions still open on this client (each sender holds one). */
  get subscriptions(): number {
    return this.listeners.size;
  }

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

/**
 * DR2: a dictation the vault forgets (text delivered, or discarded) let go of its sender, but the
 * sender kept its raw-message subscription on the client: one leaked listener (and a reachable
 * sender with its audio) per dictation for as long as the client lived.
 */
describe("DictationVault lets go of the client when it forgets a dictation", () => {
  function begin(vault: DictationVault, daemon: FakeDaemon) {
    const job = vault.begin({
      serverId: "host-1",
      target: "agent:host-1:a1",
      format: PCM,
      client: daemon as unknown as DictationStreamClient,
    });
    job.sender.enqueueSegment("AAAA");
    return job;
  }

  it("release after the text landed closes the sender's subscription", async () => {
    const daemon = new FakeDaemon();
    const vault = appRun(memoryStorage(), createMemoryDictationAudioDisk(), daemon);
    const job = begin(vault, daemon);
    expect(daemon.subscriptions).toBe(1);
    await expect(vault.finish(job.record.dictationId)).resolves.toBe("said before the app closed");
    vault.release(job.record.dictationId);
    expect(daemon.subscriptions).toBe(0);
  });

  it("discard closes it too, after telling the daemon to cancel", async () => {
    const daemon = new FakeDaemon();
    const cancelled: string[] = [];
    daemon.cancelDictationStream = (dictationId?: string) => {
      if (dictationId) cancelled.push(dictationId);
    };
    const vault = appRun(memoryStorage(), createMemoryDictationAudioDisk(), daemon);
    const job = begin(vault, daemon);
    await job.sender.restartStream("start");
    vault.discard(job.record.dictationId);
    expect(cancelled).toEqual([job.record.dictationId]);
    expect(daemon.subscriptions).toBe(0);
  });

  it("many dictations in a row leave no subscriptions behind", async () => {
    const daemon = new FakeDaemon();
    const vault = appRun(memoryStorage(), createMemoryDictationAudioDisk(), daemon);
    for (let i = 0; i < 5; i += 1) {
      const job = begin(vault, daemon);
      await vault.finish(job.record.dictationId);
      vault.release(job.record.dictationId);
    }
    const kept = begin(vault, daemon);
    expect(daemon.subscriptions).toBe(1);
    expect(vault.get(kept.record.dictationId)).not.toBeNull();
  });
});

/** OA3: an automatic OTA restart (Updates.reloadAsync) waits while it would lose a dictation. */
describe("DictationVault.hasWorkAReloadWouldLose", () => {
  it("while recording and transcribing; not once the text or the saved audio is kept", async () => {
    const storage = memoryStorage();
    const audio = createMemoryDictationAudioDisk();
    const daemon = new FakeDaemon();
    const vault = appRun(storage, audio, daemon);
    expect(vault.hasWorkAReloadWouldLose()).toBe(false);

    const job = vault.begin({
      serverId: "host-1",
      target: "agent:host-1:a1",
      format: PCM,
      client: daemon as unknown as DictationStreamClient,
    });
    job.sender.enqueueSegment("AAAA");
    expect(vault.hasWorkAReloadWouldLose()).toBe(true); // the mic is open

    const finishing = vault.finish(job.record.dictationId);
    expect(vault.hasWorkAReloadWouldLose()).toBe(true); // transcribing
    await finishing;
    await vault.flush();
    expect(vault.get(job.record.dictationId)?.record.state).toBe("transcribed");
    expect(vault.hasWorkAReloadWouldLose()).toBe(false); // hydrate() brings the text back
  });

  it("while a failed dictation's audio is not on disk yet", async () => {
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
    vault.markFailed(job.record.dictationId, "mic lost");
    expect(vault.hasWorkAReloadWouldLose()).toBe(true); // the save has only started
    await settle();
    await vault.flush();
    expect(vault.get(job.record.dictationId)?.record.audioSaved).toBe(true);
    expect(vault.hasWorkAReloadWouldLose()).toBe(false); // hydrate() restores it for retry
  });
});
