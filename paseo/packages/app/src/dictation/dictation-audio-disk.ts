/**
 * Where the dictation vault keeps captured audio so a dictation outlives the app. Web (and the
 * desktop app): IndexedDB, one entry per dictation, so a reload or a closed tab keeps the audio
 * for retry. Native: dictation-audio-disk.native.ts. Without IndexedDB the audio stays in memory.
 */
export interface DictationAudioDisk {
  readonly available: boolean;
  save(dictationId: string, segments: readonly string[]): Promise<void>;
  load(dictationId: string): Promise<string[] | null>;
  remove(dictationId: string): Promise<void>;
}

const DB_NAME = "paseo-dictation-audio";
const STORE_NAME = "dictations";

function request<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.addEventListener("success", () => resolve(req.result));
    req.addEventListener("error", () => reject(req.error ?? new Error("IndexedDB request failed")));
  });
}

/** Captured audio in IndexedDB: key the dictation id, value its base64 segments. */
export function createIndexedDbDictationAudioDisk(
  idb: IDBFactory,
  databaseName: string = DB_NAME,
): DictationAudioDisk {
  let db: Promise<IDBDatabase> | null = null;
  const open = (): Promise<IDBDatabase> => {
    db ??= new Promise<IDBDatabase>((resolve, reject) => {
      const req = idb.open(databaseName, 1);
      req.onupgradeneeded = () => {
        if (!req.result.objectStoreNames.contains(STORE_NAME)) {
          req.result.createObjectStore(STORE_NAME);
        }
      };
      req.addEventListener("success", () => resolve(req.result));
      req.addEventListener("error", () => {
        db = null;
        reject(req.error ?? new Error("Could not open the dictation audio store"));
      });
    });
    return db;
  };
  const store = async (mode: IDBTransactionMode) =>
    (await open()).transaction(STORE_NAME, mode).objectStore(STORE_NAME);
  return {
    available: true,
    async save(dictationId, segments) {
      await request((await store("readwrite")).put([...segments], dictationId));
    },
    async load(dictationId) {
      const value: unknown = await request((await store("readonly")).get(dictationId));
      if (!Array.isArray(value) || value.length === 0) return null;
      return value.filter((segment): segment is string => typeof segment === "string");
    },
    async remove(dictationId) {
      await request((await store("readwrite")).delete(dictationId));
    },
  };
}

const noDisk: DictationAudioDisk = {
  available: false,
  save: async () => {},
  load: async () => null,
  remove: async () => {},
};

export const dictationAudioDisk: DictationAudioDisk = globalThis.indexedDB
  ? createIndexedDbDictationAudioDisk(globalThis.indexedDB)
  : noDisk;

/** An in-memory disk for tests (and the shape a new platform store has to match). */
export function createMemoryDictationAudioDisk(): DictationAudioDisk & {
  files: Map<string, string[]>;
} {
  const files = new Map<string, string[]>();
  return {
    available: true,
    files,
    save: async (dictationId, segments) => {
      files.set(dictationId, [...segments]);
    },
    load: async (dictationId) => files.get(dictationId) ?? null,
    remove: async (dictationId) => {
      files.delete(dictationId);
    },
  };
}
