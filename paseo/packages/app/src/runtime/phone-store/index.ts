import AsyncStorage from "@react-native-async-storage/async-storage";
import type { ReplicaRowStore } from "@/runtime/replica-cache/row-store";
import { DEVICE_SERVER_ID } from "@/runtime/replica-cache/row-store-schema";
import { createReplicaRowStore } from "@/runtime/replica-cache/row-store-factory";

/**
 * R10: phone.sqlite, the one on-device store. Synced collections (heads, chat logs, tool bodies),
 * their sync cursors, the outbox and drafts all live in it (IndexedDB backs the same rows on the
 * web build). Host-scoped rows are cached copies the budget may evict; rows under DEVICE_SERVER_ID
 * (outbox, drafts) belong to this device and are never evicted.
 *
 * Rollback, for one release: the build flag EXPO_PUBLIC_PASEO_PHONE_STORE=0, or the runtime switch
 * `paseo-phone-store` = "off" in AsyncStorage (read at start), puts the outbox and drafts back in
 * AsyncStorage and turns sync cursors off, so the app runs on the old stores. Switching either way
 * copies the outbox and drafts across once at start, so nothing typed or queued is lost.
 */

/** Runtime switch: "off" uses the old stores from the next start; "on" or absent follows the build. */
export const PHONE_STORE_SWITCH_KEY = "paseo-phone-store";
/** The mode the last start ran in, so a switch is noticed and the device rows copied across. */
export const PHONE_STORE_MODE_KEY = "paseo-phone-store-mode";

/** AsyncStorage key → phone store row kind, for the device-owned blobs. */
const DEVICE_BLOBS = {
  "paseo-outbox": "outbox",
  "paseo-drafts": "draft",
} as const;
export type DeviceBlobKey = keyof typeof DEVICE_BLOBS;

interface KeyValueStorage {
  getItem(key: string): Promise<string | null>;
  setItem(key: string, value: string): Promise<void>;
  removeItem(key: string): Promise<void>;
}

function buildDefaultEnabled(): boolean {
  return process.env.EXPO_PUBLIC_PASEO_PHONE_STORE?.trim() !== "0";
}

let rowStore: ReplicaRowStore | null = null;
let createRowStore: () => ReplicaRowStore = createReplicaRowStore;
let legacy: KeyValueStorage = AsyncStorage;
let buildEnabled = buildDefaultEnabled();
let enabled = buildEnabled;
let ready: Promise<void> | null = null;

/** The shared phone store (opened lazily by its first user). */
export function getPhoneStore(): ReplicaRowStore {
  rowStore ??= createRowStore();
  return rowStore;
}

/** Whether this run uses phone.sqlite for device rows and sync cursors. Settled by phoneStoreReady. */
export function isPhoneStoreEnabled(): boolean {
  return enabled;
}

/**
 * Reads the runtime switch and, when the mode changed since the last start, copies the outbox and
 * drafts across. Every reader of device rows waits for this first.
 */
export function phoneStoreReady(): Promise<void> {
  ready ??= (async () => {
    let lastMode: string | null = null;
    try {
      const override = await legacy.getItem(PHONE_STORE_SWITCH_KEY);
      enabled = buildEnabled;
      if (override === "off") enabled = false;
      if (override === "on") enabled = true;
      lastMode = await legacy.getItem(PHONE_STORE_MODE_KEY);
    } catch (error) {
      console.warn("[PhoneStore] could not read the store switch", error);
      enabled = buildEnabled;
    }
    if (enabled) {
      try {
        await getPhoneStore().open();
      } catch (error) {
        // No usable database (a browser without IndexedDB, a broken file): this run keeps the old
        // stores. The mode stays unrecorded, so a later start that can open it copies across.
        console.warn("[PhoneStore] could not open the phone store; using the old stores", error);
        enabled = false;
        return;
      }
    }
    const mode = enabled ? "on" : "off";
    if (lastMode === mode) return;
    try {
      if (enabled) await copyBlobs(legacyBlobs(), phoneBlobs());
      // First start ever on the old stores: nothing to copy back.
      else if (lastMode === "on") await copyBlobs(phoneBlobs(), legacyBlobs());
      await legacy.setItem(PHONE_STORE_MODE_KEY, mode);
    } catch (error) {
      // Leave the mode unrecorded so the next start tries the copy again.
      console.warn("[PhoneStore] could not move the outbox and drafts", error);
    }
  })();
  return ready;
}

/** Sets the runtime switch; it takes effect at the next start. `null` follows the build. */
export async function setPhoneStoreSwitch(value: "on" | "off" | null): Promise<void> {
  if (value === null) await legacy.removeItem(PHONE_STORE_SWITCH_KEY);
  else await legacy.setItem(PHONE_STORE_SWITCH_KEY, value);
}

interface BlobStorage {
  get(key: DeviceBlobKey): Promise<string | null>;
  set(key: DeviceBlobKey, value: string): Promise<void>;
}

function legacyBlobs(): BlobStorage {
  return {
    get: (key) => legacy.getItem(key),
    set: (key, value) => legacy.setItem(key, value),
  };
}

function phoneBlobs(): BlobStorage {
  return {
    get: async (key) => {
      const store = getPhoneStore();
      await store.open();
      const rows = await store.read(DEVICE_SERVER_ID, [DEVICE_BLOBS[key]], [key]);
      return rows[0]?.payload ?? null;
    },
    set: async (key, value) => {
      const store = getPhoneStore();
      await store.open();
      await store.apply({
        upserts: [{ serverId: DEVICE_SERVER_ID, kind: DEVICE_BLOBS[key], id: key, payload: value }],
        deletes: [],
      });
    },
  };
}

async function copyBlobs(from: BlobStorage, to: BlobStorage): Promise<void> {
  for (const key of Object.keys(DEVICE_BLOBS) as DeviceBlobKey[]) {
    const value = await from.get(key);
    if (value !== null) await to.set(key, value);
  }
}

/**
 * Key-value storage for a device blob (the outbox or the drafts): phone.sqlite when the phone
 * store is on, AsyncStorage when it is rolled back. Waits for phoneStoreReady before any access.
 */
export function createDeviceBlobStorage(key: DeviceBlobKey): KeyValueStorage {
  const route = async (): Promise<KeyValueStorage> => {
    await phoneStoreReady();
    if (!enabled) return legacy;
    const blobs = phoneBlobs();
    return {
      getItem: async (name) => (name === key ? blobs.get(key) : legacy.getItem(name)),
      setItem: async (name, value) =>
        name === key ? blobs.set(key, value) : legacy.setItem(name, value),
      removeItem: async (name) => {
        if (name !== key) return legacy.removeItem(name);
        const store = getPhoneStore();
        await store.open();
        await store.apply({
          upserts: [],
          deletes: [{ serverId: DEVICE_SERVER_ID, kind: DEVICE_BLOBS[key], id: key }],
        });
      },
    };
  };
  return {
    getItem: async (name) => (await route()).getItem(name),
    setItem: async (name, value) => (await route()).setItem(name, value),
    removeItem: async (name) => (await route()).removeItem(name),
  };
}

/** Tests only. */
export function resetPhoneStoreForTests(options: {
  rowStore?: ReplicaRowStore;
  legacy?: KeyValueStorage;
  buildEnabled?: boolean;
}): void {
  rowStore = options.rowStore ?? null;
  createRowStore = createReplicaRowStore;
  legacy = options.legacy ?? AsyncStorage;
  buildEnabled = options.buildEnabled ?? buildDefaultEnabled();
  enabled = buildEnabled;
  ready = null;
}
