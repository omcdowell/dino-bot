import { beforeEach, describe, expect, it, vi } from "vitest";
import { createNodeSqliteDriver } from "@/runtime/replica-cache/node-sqlite-driver";
import { createSqliteReplicaRowStore } from "@/runtime/replica-cache/row-store-sqlite";
import type { ReplicaRowStore } from "@/runtime/replica-cache/row-store";
import {
  createDeviceBlobStorage,
  isPhoneStoreEnabled,
  PHONE_STORE_MODE_KEY,
  PHONE_STORE_SWITCH_KEY,
  phoneStoreReady,
  resetPhoneStoreForTests,
} from "./index";

function memoryStorage(initial: Record<string, string> = {}) {
  const values = new Map(Object.entries(initial));
  return {
    values,
    getItem: async (key: string) => values.get(key) ?? null,
    setItem: async (key: string, value: string) => {
      values.set(key, value);
    },
    removeItem: async (key: string) => {
      values.delete(key);
    },
  };
}

/** One phone.sqlite file that survives "restarts" (a new store object on the same database). */
function phoneFile() {
  const driver = createNodeSqliteDriver();
  return () => createSqliteReplicaRowStore(driver, 2);
}

function start(options: {
  file: () => ReplicaRowStore;
  legacy: ReturnType<typeof memoryStorage>;
  buildEnabled?: boolean;
}) {
  resetPhoneStoreForTests({
    rowStore: options.file(),
    legacy: options.legacy,
    buildEnabled: options.buildEnabled ?? true,
  });
  return {
    outbox: createDeviceBlobStorage("paseo-outbox"),
    drafts: createDeviceBlobStorage("paseo-drafts"),
  };
}

describe("phone store (R10) and its rollback switch", () => {
  beforeEach(() => resetPhoneStoreForTests({}));

  it("moves the outbox and drafts from AsyncStorage into phone.sqlite on the first start", async () => {
    const file = phoneFile();
    const legacy = memoryStorage({ "paseo-outbox": '{"queued":1}', "paseo-drafts": '{"d":1}' });
    const stores = start({ file, legacy });
    expect(await stores.outbox.getItem("paseo-outbox")).toBe('{"queued":1}');
    expect(isPhoneStoreEnabled()).toBe(true);
    expect(legacy.values.get(PHONE_STORE_MODE_KEY)).toBe("on");

    await stores.outbox.setItem("paseo-outbox", '{"queued":2}');
    // Written to phone.sqlite only.
    expect(legacy.values.get("paseo-outbox")).toBe('{"queued":1}');
    const next = start({ file, legacy });
    expect(await next.outbox.getItem("paseo-outbox")).toBe('{"queued":2}');
    expect(await next.drafts.getItem("paseo-drafts")).toBe('{"d":1}');
  });

  it("rolls back with the runtime switch, copying what phone.sqlite held, and forward again", async () => {
    const file = phoneFile();
    const legacy = memoryStorage();
    const on = start({ file, legacy });
    await phoneStoreReady();
    await on.outbox.setItem("paseo-outbox", '{"typed":"on phone store"}');
    await on.drafts.setItem("paseo-drafts", '{"draft":"on phone store"}');

    legacy.values.set(PHONE_STORE_SWITCH_KEY, "off");
    const off = start({ file, legacy });
    expect(await off.outbox.getItem("paseo-outbox")).toBe('{"typed":"on phone store"}');
    expect(isPhoneStoreEnabled()).toBe(false);
    expect(legacy.values.get(PHONE_STORE_MODE_KEY)).toBe("off");
    await off.drafts.setItem("paseo-drafts", '{"draft":"typed while rolled back"}');
    expect(legacy.values.get("paseo-drafts")).toBe('{"draft":"typed while rolled back"}');

    legacy.values.delete(PHONE_STORE_SWITCH_KEY);
    const back = start({ file, legacy });
    expect(await back.drafts.getItem("paseo-drafts")).toBe('{"draft":"typed while rolled back"}');
    expect(isPhoneStoreEnabled()).toBe(true);
  });

  it("the build flag off runs on the old stores and never opens phone.sqlite", async () => {
    let opened = false;
    const legacy = memoryStorage({ "paseo-outbox": "x" });
    const stores = start({
      file: () => ({ open: async () => void (opened = true) }) as unknown as ReplicaRowStore,
      legacy,
      buildEnabled: false,
    });
    expect(await stores.outbox.getItem("paseo-outbox")).toBe("x");
    expect(opened).toBe(false);
    expect(isPhoneStoreEnabled()).toBe(false);
  });

  it("keeps the old stores for this run when phone.sqlite cannot open", async () => {
    const legacy = memoryStorage({ "paseo-outbox": "kept" });
    const stores = start({
      file: () =>
        ({
          open: async () => {
            throw new Error("no database");
          },
        }) as unknown as ReplicaRowStore,
      legacy,
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    expect(await stores.outbox.getItem("paseo-outbox")).toBe("kept");
    expect(isPhoneStoreEnabled()).toBe(false);
    expect(legacy.values.has(PHONE_STORE_MODE_KEY)).toBe(false);
    warn.mockRestore();
  });
});
