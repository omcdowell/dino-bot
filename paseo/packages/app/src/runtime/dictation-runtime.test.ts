import { describe, expect, it, vi } from "vitest";
import { startDictationRuntime } from "./dictation-runtime";

type Store = Parameters<typeof startDictationRuntime>[0];
type AppStateApi = Parameters<typeof startDictationRuntime>[2];

function fakeStore() {
  const status = new Map<string, "online" | "offline">([["host-1", "offline"]]);
  const listeners = new Set<() => void>();
  const store = {
    getClient: () => null,
    listServerIds: () => [...status.keys()],
    getSnapshot: (id: string) => ({ connectionStatus: status.get(id) }),
    subscribeAll: (listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  } as unknown as Store;
  const set = (id: string, value: "online" | "offline") => {
    status.set(id, value);
    for (const listener of listeners) listener();
  };
  return { store, set };
}

function fakeVault() {
  return {
    configure: vi.fn(),
    hydrate: vi.fn(async () => {}),
    hostOnline: vi.fn(),
    checkpoint: vi.fn(async () => {}),
  };
}

function fakeAppState() {
  let listener: ((state: string) => void) | null = null;
  const api = {
    addEventListener: (_event: string, next: (state: string) => void) => {
      listener = next;
      return { remove: () => undefined };
    },
  } as unknown as AppStateApi;
  return { api, change: (state: string) => listener?.(state) };
}

describe("startDictationRuntime", () => {
  it("retries a host's dictations each time it comes back online, once per edge", async () => {
    const { store, set } = fakeStore();
    const vault = fakeVault();
    const stop = startDictationRuntime(store, vault, fakeAppState().api);
    await Promise.resolve();
    expect(vault.hydrate).toHaveBeenCalledTimes(1);
    expect(vault.hostOnline).not.toHaveBeenCalled();

    set("host-1", "online");
    set("host-1", "online");
    expect(vault.hostOnline).toHaveBeenCalledTimes(1);
    set("host-1", "offline");
    set("host-1", "online");
    expect(vault.hostOnline).toHaveBeenCalledTimes(2);
    stop();
  });

  it("saves recorded audio when the app goes to the background", () => {
    const { store } = fakeStore();
    const vault = fakeVault();
    const appState = fakeAppState();
    const stop = startDictationRuntime(store, vault, appState.api);
    appState.change("background");
    expect(vault.checkpoint).toHaveBeenCalledTimes(1);
    stop();
  });
});
