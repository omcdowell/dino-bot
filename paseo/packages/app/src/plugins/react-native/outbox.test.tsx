/**
 * @vitest-environment jsdom
 */
import type { ReactNode } from "react";
import { act, renderHook } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.hoisted(() => {
  (globalThis as unknown as { __DEV__: boolean }).__DEV__ = false;
});

/** The outbox's disk, in memory. */
const outboxDisk = new Map<string, string>();

const { default: AsyncStorage } = await import("@react-native-async-storage/async-storage");
const { useDraftStore, flushDraftPersistStorage } = await import("@/stores/draft-store");
const { pluginOutboxTarget, flushOutbox, setOutboxBackingStorageForTests } =
  await import("@/stores/outbox-store");
const { PluginInstallationIdContext } = await import("../installation-context");
const { pluginDraftKey, usePluginDraft, usePluginOutbox } = await import("./outbox");

function wrapper({ children }: { children: ReactNode }) {
  return (
    <PluginInstallationIdContext.Provider value="bots">
      {children}
    </PluginInstallationIdContext.Provider>
  );
}

beforeEach(() => {
  outboxDisk.clear();
  setOutboxBackingStorageForTests({
    getItem: async (key: string) => outboxDisk.get(key) ?? null,
    setItem: async (key: string, value: string) => {
      outboxDisk.set(key, value);
    },
  });
});

/**
 * DS2 gap 2: the bots group draft lived in a module Map (group-dictation.ts keepDraft), so an app kill or a
 * web reload lost a dictated draft. It is now a draft in the app's saved draft store ("paseo-drafts").
 */
describe("usePluginDraft", () => {
  it("saves the group draft in the app's draft store, on disk, and gives it back to a new screen", async () => {
    const first = renderHook(() => usePluginDraft({ serverId: "srv", key: "group:g1" }), {
      wrapper,
    });
    act(() => first.result.current.setText("dictated words"));
    expect(first.result.current.text).toBe("dictated words");
    first.unmount();

    await flushDraftPersistStorage();
    const raw = await AsyncStorage.getItem("paseo-drafts");
    const saved = JSON.parse(raw ?? "{}");
    expect(saved.state.drafts[pluginDraftKey("srv", "bots", "group:g1")].input.text).toBe(
      "dictated words",
    );

    // An app restart: the store comes back from disk.
    useDraftStore.setState({ drafts: {} });
    await useDraftStore.persist.rehydrate();
    const second = renderHook(() => usePluginDraft({ serverId: "srv", key: "group:g1" }), {
      wrapper,
    });
    expect(second.result.current.text).toBe("dictated words");

    // Another group and another plugin have their own drafts.
    const other = renderHook(() => usePluginDraft({ serverId: "srv", key: "group:g2" }), {
      wrapper,
    });
    expect(other.result.current.text).toBe("");

    act(() => second.result.current.setText(""));
    expect(second.result.current.text).toBe("");
  });

  it("DM1 group chat: dictated text keeps its flag with the saved group draft, across a remount and a restart", async () => {
    const first = renderHook(() => usePluginDraft({ serverId: "srv", key: "group:dm1" }), {
      wrapper,
    });
    act(() => {
      first.result.current.markDictated?.();
      first.result.current.setText("spoken words");
    });
    expect(first.result.current.dictated).toBe(true);
    first.unmount();

    await flushDraftPersistStorage();
    useDraftStore.setState({ drafts: {} });
    await useDraftStore.persist.rehydrate();
    const second = renderHook(() => usePluginDraft({ serverId: "srv", key: "group:dm1" }), {
      wrapper,
    });
    expect(second.result.current.text).toBe("spoken words");
    expect(second.result.current.dictated).toBe(true);

    // Sent (the composer empties): the next message starts typed.
    act(() => second.result.current.setText(""));
    act(() => second.result.current.setText("typed"));
    expect(second.result.current.dictated).toBe(false);
  });
});

describe("usePluginOutbox", () => {
  it("send saves the message for the plugin's group, under this plugin, before any network", async () => {
    const { result } = renderHook(() => usePluginOutbox({ serverId: "srv", key: "group:g1" }), {
      wrapper,
    });
    let id = "";
    await act(async () => {
      id = await result.current.send({
        method: "rooms.post",
        input: { groupId: "g1", text: "hello" },
        text: "hello",
      });
    });
    await flushOutbox();
    const record = JSON.parse(outboxDisk.get("paseo-outbox") ?? "{}").records[0];
    expect(record).toMatchObject({
      clientMessageId: id,
      serverId: "srv",
      agentId: pluginOutboxTarget("bots", "group:g1"),
      plugin: { pluginId: "bots", method: "rooms.post", input: { groupId: "g1", text: "hello" } },
    });
    expect(result.current.messages).toMatchObject([{ id, text: "hello", state: "sending" }]);

    // Another group's composer does not see it.
    const other = renderHook(() => usePluginOutbox({ serverId: "srv", key: "group:g2" }), {
      wrapper,
    });
    expect(other.result.current.messages).toEqual([]);
  });

  it("is only available inside a plugin surface", () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const useOutsideAPlugin = () => usePluginOutbox({ serverId: "srv", key: "k" });
    expect(() => renderHook(useOutsideAPlugin)).toThrow();
  });
});
