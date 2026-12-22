import AsyncStorage from "@react-native-async-storage/async-storage";
import { z } from "zod";
import {
  DictationStreamSender,
  type DictationStreamClient,
} from "@/dictation/dictation-stream-sender";
import { dictationAudioDisk, type DictationAudioDisk } from "@/dictation/dictation-audio-disk";
import { generateMessageId } from "@/types/stream";

/**
 * Every dictation lives here, owned by the app, from the moment it starts until its text has
 * reached a composer or the user discards it. The screen that started it (an agent composer, a
 * plugin screen) only borrows it: when that screen unmounts mid-recording (route switch, plugin
 * reload, navigation) the vault finishes the dictation on its own and keeps the text for the next
 * mount of the same composer (`target`). Nothing in here is dropped without the user asking.
 *
 * States:
 * - recording: the mic is open (or was, when the screen went away before confirm).
 * - transcribing: finish sent, waiting for the daemon's final text.
 * - transcribed: the daemon's text is here; it lands in the composer on the next delivery.
 * - failed: the audio is kept; retried when the host comes back, or by the user's Retry.
 *
 * Record and text go to AsyncStorage; the audio goes to disk (files on native, IndexedDB on web),
 * written when the recording stops and when the app goes to the background, so a dictation also
 * survives the app being killed. Retries reuse the same dictationId: the daemon keeps a finished
 * dictation's text for a while and answers a repeat from it (dictation-stream-manager.ts).
 */
export type DictationRecordState = "recording" | "transcribing" | "transcribed" | "failed";

export interface DictationRecord {
  dictationId: string;
  serverId: string;
  /** The composer the text belongs to, e.g. `agent:<serverId>:<agentId>`. */
  target: string;
  format: string;
  state: DictationRecordState;
  createdAt: number;
  text?: string;
  error?: string;
  /** True when the audio is saved on disk. */
  audioSaved?: boolean;
  /** Failed because the daemon heard no speech: kept for the user, never retried on its own. */
  noSpeech?: boolean;
}

export interface DictationJob {
  readonly record: DictationRecord;
  readonly sender: DictationStreamSender;
}

interface JobEntry extends DictationJob {
  record: DictationRecord;
  /** A mounted screen shows this dictation and delivers its text. */
  attached: boolean;
  finishing: Promise<string> | null;
  /** Finish attempts so far (a retry replays the stream from the daemon's ack). */
  attempts: number;
  /** Retries started by the vault itself (host online, detach); capped. */
  autoAttempts: number;
  lastClient: DictationStreamClient | null;
}

export interface DictationVaultStorage {
  loadRecords(): Promise<DictationRecord[]>;
  saveRecords(records: DictationRecord[]): Promise<void>;
}

export interface DictationVaultDeps {
  /** The host's current client: follows route switches (a new DaemonClient per connection). */
  getClient?: (serverId: string) => DictationStreamClient | null;
  storage?: DictationVaultStorage;
  audio?: DictationAudioDisk;
}

const STORAGE_KEY = "paseo-dictations";
const MAX_AUTO_ATTEMPTS = 3;
/** Text nobody came back for is kept this long, then dropped on the next start. */
const RECORD_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

const PersistedRecordSchema = z.object({
  dictationId: z.string(),
  serverId: z.string(),
  target: z.string(),
  format: z.string(),
  state: z.enum(["recording", "transcribing", "transcribed", "failed"]),
  createdAt: z.number(),
  text: z.string().optional(),
  error: z.string().optional(),
  audioSaved: z.boolean().optional(),
  noSpeech: z.boolean().optional(),
});
const PersistedSchema = z.object({ records: z.array(PersistedRecordSchema) });

export const DICTATION_KEPT_FOR_RETRY_MESSAGE =
  "Dictation stopped before it was transcribed. Your recording is kept: tap retry.";
export const DICTATION_AUDIO_LOST_MESSAGE =
  "A dictation could not be recovered: the app closed before its recording was saved.";

export const DICTATION_NO_SPEECH_MESSAGE =
  "No speech was heard in that recording. It is kept: retry or discard.";

export const DICTATION_NOTHING_RECORDED_MESSAGE =
  "Nothing was recorded. Check the microphone and try again.";

/** The daemon answered with no text for a recording that had audio. */
export class DictationNoSpeechError extends Error {
  constructor() {
    super(DICTATION_NO_SPEECH_MESSAGE);
    this.name = "DictationNoSpeechError";
  }
}

const asyncStorageRecords: DictationVaultStorage = {
  async loadRecords() {
    const raw = await AsyncStorage.getItem(STORAGE_KEY);
    if (!raw) return [];
    const parsed = PersistedSchema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data.records : [];
  },
  async saveRecords(records) {
    await AsyncStorage.setItem(STORAGE_KEY, JSON.stringify({ records }));
  },
};

export class DictationVault {
  private jobs = new Map<string, JobEntry>();
  private listeners = new Set<() => void>();
  private getClient: (serverId: string) => DictationStreamClient | null = () => null;
  private storage: DictationVaultStorage = asyncStorageRecords;
  private audio: DictationAudioDisk = dictationAudioDisk;
  private writeChain: Promise<void> = Promise.resolve();
  private hydration: Promise<void> | null = null;
  /** Lost recordings found at start, shown by the next screen that mounts for their target. */
  private lostNotices: DictationRecord[] = [];

  configure(deps: DictationVaultDeps): void {
    if (deps.getClient) this.getClient = deps.getClient;
    if (deps.storage) this.storage = deps.storage;
    if (deps.audio) this.audio = deps.audio;
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  list(): DictationRecord[] {
    return Array.from(this.jobs.values(), (job) => Object.assign({}, job.record));
  }

  get(dictationId: string): DictationJob | null {
    return this.jobs.get(dictationId) ?? null;
  }

  /** A new recording, attached to the screen that starts it. */
  begin(params: {
    serverId: string;
    target: string;
    format: string;
    client: DictationStreamClient | null;
  }): DictationJob {
    const dictationId = generateMessageId();
    const sender = new DictationStreamSender({
      client: params.client,
      format: params.format,
      createDictationId: () => dictationId,
    });
    const job: JobEntry = {
      record: {
        dictationId,
        serverId: params.serverId,
        target: params.target,
        format: params.format,
        state: "recording",
        createdAt: Date.now(),
      },
      sender,
      attached: true,
      finishing: null,
      attempts: 0,
      autoAttempts: 0,
      lastClient: params.client,
    };
    this.jobs.set(dictationId, job);
    this.commit();
    return job;
  }

  setClient(dictationId: string, client: DictationStreamClient | null): void {
    const job = this.jobs.get(dictationId);
    if (!job || !client) return;
    job.lastClient = client;
    job.sender.setClient(client);
  }

  /**
   * Transcribe the captured audio. One finish at a time per dictation: a second call while one is
   * in flight gets the same promise. The text is kept here (`transcribed`) whether or not the
   * caller is still mounted to receive it; a failure leaves the audio for retry (`failed`).
   */
  finish(dictationId: string, client?: DictationStreamClient | null): Promise<string> {
    const job = this.jobs.get(dictationId);
    if (!job) return Promise.reject(new Error("Dictation is gone"));
    if (job.finishing) return job.finishing;
    if (job.record.state === "transcribed") return Promise.resolve(job.record.text ?? "");

    const resolved = client ?? this.getClient(job.record.serverId) ?? job.lastClient;
    if (resolved) {
      job.lastClient = resolved;
      job.sender.setClient(resolved);
    }
    if (job.record.noSpeech) {
      // The daemon keeps the empty text for this id: drop it so the retry is a fresh STT pass.
      job.sender.cancel();
    } else if (job.attempts > 0) {
      job.sender.resetStreamForReplay();
    }
    job.attempts += 1;
    job.record = { ...job.record, state: "transcribing", error: undefined, noSpeech: undefined };

    const finalSeq = job.sender.getFinalSeq();
    const finishing = (async () => {
      try {
        const result = await job.sender.finish(finalSeq);
        if (this.jobs.get(dictationId) !== job) return result.text;
        if (!result.text.trim() && job.sender.hasSegments()) {
          // Never a silent idle: the user hears about it and decides (retry or discard).
          job.record = {
            ...job.record,
            state: "failed",
            error: DICTATION_NO_SPEECH_MESSAGE,
            noSpeech: true,
          };
          job.finishing = null;
          this.commit();
          void this.saveAudio(job);
          throw new DictationNoSpeechError();
        }
        job.record = { ...job.record, state: "transcribed", text: result.text, error: undefined };
        job.finishing = null;
        this.commit();
        return result.text;
      } catch (error) {
        if (error instanceof DictationNoSpeechError) throw error;
        if (this.jobs.get(dictationId) === job) {
          job.record = {
            ...job.record,
            state: "failed",
            error: error instanceof Error ? error.message : String(error),
          };
          job.finishing = null;
          this.commit();
        }
        throw error;
      }
    })();
    // In flight before anyone hears of it: a listener that reacts by finishing gets this promise.
    job.finishing = finishing;
    this.commit();
    void this.saveAudio(job);
    return finishing;
  }

  /** The mic was lost (call, Siri) with no daemon to finish on: keep the audio for retry. */
  markFailed(dictationId: string, message: string): void {
    const job = this.jobs.get(dictationId);
    if (!job || job.finishing) return;
    job.record = { ...job.record, state: "failed", error: message };
    this.commit();
    void this.saveAudio(job);
  }

  /** The user cancelled or discarded: the only way a dictation with audio goes without text. */
  discard(dictationId: string): void {
    const job = this.jobs.get(dictationId);
    if (!job) return;
    try {
      job.sender.cancel();
    } catch {
      // the daemon side expires on its own
    }
    this.remove(job);
  }

  /** Its text reached a composer (or there was none): forget it. */
  release(dictationId: string): void {
    const job = this.jobs.get(dictationId);
    if (job) this.remove(job);
  }

  attach(dictationId: string): void {
    const job = this.jobs.get(dictationId);
    if (job) job.attached = true;
  }

  /**
   * The screen that held this dictation is gone (its mic already stopped). A recording is
   * finished now; a failed one waits for the host to come back. The text waits for the next
   * mount of the same target.
   */
  detach(dictationId: string): void {
    const job = this.jobs.get(dictationId);
    if (!job) return;
    job.attached = false;
    if (job.record.state === "recording") {
      if (!job.sender.hasSegments()) {
        this.discard(dictationId);
        return;
      }
      this.autoFinish(job);
      return;
    }
    this.notify();
  }

  /** A transcribed dictation for this target that no mounted screen is delivering. */
  claimable(target: string): DictationJob | null {
    for (const job of this.jobs.values()) {
      if (job.record.target === target && !job.attached && job.record.state === "transcribed") {
        return job;
      }
    }
    return null;
  }

  /** An unfinished dictation for this target that no screen shows: a new mount takes it over. */
  adoptable(target: string): DictationJob | null {
    for (const job of this.jobs.values()) {
      if (
        job.record.target === target &&
        !job.attached &&
        (job.record.state === "transcribing" || job.record.state === "failed")
      ) {
        return job;
      }
    }
    return null;
  }

  /** Recordings found at start that had no saved audio. Taken once. */
  takeLostNotice(target: string): DictationRecord | null {
    const index = this.lostNotices.findIndex((record) => record.target === target);
    if (index < 0) return null;
    const [record] = this.lostNotices.splice(index, 1);
    return record ?? null;
  }

  /** The host is reachable again: retry its failed dictations (same dictationId). */
  hostOnline(serverId: string): void {
    for (const job of this.jobs.values()) {
      if (job.record.serverId !== serverId) continue;
      if (job.record.state !== "failed" || job.finishing || job.record.noSpeech) continue;
      this.autoFinish(job);
    }
  }

  /** The app is going to the background: save what has been recorded so far. */
  checkpoint(): Promise<void> {
    const saves = [...this.jobs.values()]
      .filter((job) => job.record.state !== "transcribed" && job.sender.hasSegments())
      .map((job) => this.saveAudio(job));
    return Promise.all(saves).then(() => undefined);
  }

  /**
   * Something a restart of the JS would lose (ota/ota-auto-apply.ts): a recording (the mic is
   * open), a transcription in flight, or a failed dictation whose audio is not on disk yet. What
   * hydrate() brings back is not counted: transcribed text, and failed audio already saved.
   */
  hasWorkAReloadWouldLose(): boolean {
    for (const job of this.jobs.values()) {
      const { state, audioSaved } = job.record;
      if (state === "recording" || state === "transcribing" || job.finishing) return true;
      if (state === "failed" && !audioSaved && job.sender.hasSegments()) return true;
    }
    return false;
  }

  /** Resolves once the records saved so far are on disk. */
  flush(): Promise<void> {
    return this.writeChain;
  }

  /** Load what an earlier run of the app left: text to deliver, audio to retry. */
  hydrate(): Promise<void> {
    if (this.hydration) return this.hydration;
    this.hydration = (async () => {
      let loaded: DictationRecord[] = [];
      try {
        loaded = await this.storage.loadRecords();
      } catch (error) {
        console.warn("[DictationVault] failed to load saved dictations", error);
      }
      const cutoff = Date.now() - RECORD_RETENTION_MS;
      for (const record of loaded) {
        if (this.jobs.has(record.dictationId)) continue;
        if (record.createdAt < cutoff) {
          void this.audio.remove(record.dictationId).catch(() => undefined);
          continue;
        }
        const sender = new DictationStreamSender({
          client: null,
          format: record.format,
          createDictationId: () => record.dictationId,
        });
        if (record.state !== "transcribed") {
          const segments = await this.audio.load(record.dictationId).catch(() => null);
          if (!segments || segments.length === 0) {
            this.lostNotices.push(record);
            continue;
          }
          sender.restoreSegments(segments, record.dictationId);
        }
        this.jobs.set(record.dictationId, {
          record:
            record.state === "transcribed"
              ? record
              : {
                  ...record,
                  state: "failed",
                  error: record.noSpeech
                    ? DICTATION_NO_SPEECH_MESSAGE
                    : DICTATION_KEPT_FOR_RETRY_MESSAGE,
                },
          sender,
          attached: false,
          finishing: null,
          attempts: record.state === "transcribed" ? 0 : 1,
          autoAttempts: 0,
          lastClient: null,
        });
      }
      this.commit();
    })();
    return this.hydration;
  }

  /** Tests only: forget everything, including what is saved. */
  async resetForTests(): Promise<void> {
    this.jobs.clear();
    this.listeners.clear();
    this.lostNotices = [];
    this.hydration = null;
    await this.writeChain;
    await this.storage.saveRecords([]);
  }

  private autoFinish(job: JobEntry): void {
    if (job.autoAttempts >= MAX_AUTO_ATTEMPTS) {
      this.notify();
      return;
    }
    const client = this.getClient(job.record.serverId) ?? job.lastClient;
    if (!client?.isConnected) {
      if (job.record.state !== "failed") {
        job.record = { ...job.record, state: "failed", error: DICTATION_KEPT_FOR_RETRY_MESSAGE };
        this.commit();
        void this.saveAudio(job);
      } else {
        this.notify();
      }
      return;
    }
    job.autoAttempts += 1;
    void this.finish(job.record.dictationId, client).catch((error) => {
      console.warn("[DictationVault] background finish failed; audio kept", error);
    });
  }

  private remove(job: JobEntry): void {
    if (this.jobs.get(job.record.dictationId) !== job) return;
    this.jobs.delete(job.record.dictationId);
    // Its sender listens on the client for acks: drop that, or every removed dictation's sender
    // stays subscribed (and reachable) for as long as the client lives.
    job.sender.dispose();
    if (job.record.audioSaved) {
      void this.audio.remove(job.record.dictationId).catch(() => undefined);
    }
    this.commit();
  }

  private async saveAudio(job: JobEntry): Promise<void> {
    if (!this.audio.available || !job.sender.hasSegments()) return;
    try {
      await this.audio.save(job.record.dictationId, job.sender.getSegments());
      if (this.jobs.get(job.record.dictationId) !== job || job.record.audioSaved) return;
      job.record = { ...job.record, audioSaved: true };
      this.commit();
    } catch (error) {
      console.warn("[DictationVault] failed to save dictation audio", error);
    }
  }

  private commit(): void {
    const records = [...this.jobs.values()].map((job) => job.record);
    this.writeChain = this.writeChain
      .then(() => this.storage.saveRecords(records))
      .catch((error) => console.warn("[DictationVault] failed to save dictations", error));
    this.notify();
  }

  private notify(): void {
    for (const listener of Array.from(this.listeners)) listener();
  }
}

export const dictationVault = new DictationVault();
