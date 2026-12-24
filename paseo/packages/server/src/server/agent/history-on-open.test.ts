import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, test } from "vitest";
import type { ProviderEvent, ProviderInput } from "@getpaseo/plugin/server/provider";

import { createTestLogger } from "../../test-utils/test-logger.js";
import { createTestAgentClients } from "../test-utils/fake-agent-client.js";
import { ensureAgentLoaded } from "./agent-loading.js";
import { AgentManager } from "./agent-manager.js";
import type { AgentClient, AgentSession, AgentStreamEvent } from "./agent-sdk-types.js";
import { AgentStorage } from "./agent-storage.js";
import { PluginAgentClientRegistry } from "./plugin-provider.js";

const logger = createTestLogger();
let root = "";
let storage: AgentStorage;

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), "history-on-open-"));
  storage = new AgentStorage(path.join(root, "agents"), logger);
});
afterEach(async () => {
  await storage.flush();
  await rm(root, { recursive: true, force: true });
});

const row = (type: "user_message" | "assistant_message", text: string, timestamp: string) =>
  ({
    type: "timeline",
    provider: "codex",
    timestamp,
    item: { type, text, messageId: text },
  }) as AgentStreamEvent;
const PAST = [
  row("user_message", "old question", "2026-01-01T00:00:00.000Z"),
  row("assistant_message", "old answer", "2026-01-01T00:00:01.000Z"),
];

/** An engine whose session answers streamHistory with `read`, on a new chat as on a reopened one. */
function engine(read: () => AsyncGenerator<AgentStreamEvent>) {
  const base = createTestAgentClients().codex!;
  const open = (session: AgentSession) => {
    session.streamHistory = read;
    return session;
  };
  const client: AgentClient = {
    provider: base.provider,
    capabilities: base.capabilities,
    createSession: async (...args) => open(await base.createSession(...args)),
    resumeSession: async (...args) => open(await base.resumeSession(...args)),
    fetchCatalog: (options) => base.fetchCatalog(options),
    isAvailable: () => base.isAvailable(),
  };
  return new AgentManager({ clients: { codex: client }, registry: storage, logger });
}
const texts = (manager: AgentManager, id: string) =>
  manager.getTimeline(id).map((item) => {
    if ("text" in item) return item.text;
    return "message" in item ? item.message : item.type;
  });

test("a new chat is published with the history its session has, at its own times", async () => {
  const manager = engine(async function* () {
    yield* PAST;
  });
  const seen: number[] = [];
  manager.subscribe((event) => {
    if (event.type === "agent_state" && event.agent.lifecycle !== "closed")
      seen.push(manager.getTimeline(event.agent.id).length);
  });
  const agent = await manager.createAgent({ provider: "codex", cwd: root }, undefined, {});
  expect(texts(manager, agent.id)).toEqual(["old question", "old answer"]);
  const rows = manager.fetchTimeline(agent.id, { direction: "tail", limit: 10 }).rows;
  expect(rows.map((r) => r.timestamp)).toEqual([
    "2026-01-01T00:00:00.000Z",
    "2026-01-01T00:00:01.000Z",
  ]);
  // No client ever sees the chat empty.
  expect(seen.length).toBeGreaterThan(0);
  expect(new Set(seen)).toEqual(new Set([2]));
  await manager.closeAgent(agent.id);
});

test("a new chat whose history fails to load is still made, and opening it loads the history once", async () => {
  let reads = 0;
  const manager = engine(async function* () {
    reads += 1;
    if (reads === 1) throw new Error("Pi RPC request timed out phase=get_messages");
    yield* PAST;
  });
  const agent = await manager.createAgent({ provider: "codex", cwd: root }, undefined, {});
  expect(texts(manager, agent.id)).toEqual([]);
  const deps = { agentManager: manager, agentStorage: storage, logger, retryHistory: true };
  await Promise.all([ensureAgentLoaded(agent.id, deps), ensureAgentLoaded(agent.id, deps)]);
  await ensureAgentLoaded(agent.id, deps);
  expect(reads).toBe(2);
  expect(texts(manager, agent.id)).toEqual(["old question", "old answer"]);
  await manager.closeAgent(agent.id);
});

test("a reopened chat whose replay timed out loads it when it is opened again; rows since then are not doubled", async () => {
  const live = row("assistant_message", "said meanwhile", "2026-01-02T00:00:00.000Z");
  const before = engine(async function* () {
    yield* PAST;
  });
  const agent = await before.createAgent({ provider: "codex", cwd: root }, undefined, {});
  await before.closeAgent(agent.id);
  await before.flush();
  // A daemon restart: nothing in memory, the stored record only.
  let reads = 0;
  const restarted = engine(async function* () {
    reads += 1;
    if (reads === 1) throw new Error("Pi RPC request timed out phase=get_messages");
    yield* PAST;
    yield live;
  });
  const deps = { agentManager: restarted, agentStorage: storage, logger, retryHistory: true };
  await expect(ensureAgentLoaded(agent.id, deps)).rejects.toThrow("timed out");
  await restarted.appendTimelineItem(agent.id, {
    type: "assistant_message",
    text: "said meanwhile",
  });
  const epoch = restarted.fetchTimeline(agent.id, { direction: "tail" }).epoch;
  await ensureAgentLoaded(agent.id, deps);
  expect(texts(restarted, agent.id)).toEqual(["old question", "old answer", "said meanwhile"]);
  // Rows were renumbered: a client holding the old cursor must be told to start over.
  expect(restarted.fetchTimeline(agent.id, { direction: "tail" }).epoch).not.toBe(epoch);
  await restarted.closeAgent(agent.id);
});

test("a message sent to a chat whose history cannot load is not refused; opening it keeps failing softly", async () => {
  const manager = engine(async function* () {
    if (Date.now() > 0) throw new Error("no history");
    yield* PAST;
  });
  const agent = await manager.createAgent({ provider: "codex", cwd: root }, undefined, {});
  const deps = { agentManager: manager, agentStorage: storage, logger };
  await expect(ensureAgentLoaded(agent.id, deps)).resolves.toMatchObject({ id: agent.id });
  await expect(ensureAgentLoaded(agent.id, { ...deps, retryHistory: true })).resolves.toMatchObject(
    { id: agent.id, historyPrimed: false },
  );
  await manager.closeAgent(agent.id);
});

test("two loads of one chat's history at once record it once", async () => {
  const manager = engine(async function* () {
    await new Promise((resolve) => setTimeout(resolve, 5));
    yield* PAST;
  });
  const agent = await manager.createAgent({ provider: "codex", cwd: root }, undefined, {});
  await manager.reloadAgentSession(agent.id, undefined, { rehydrateFromDisk: true });
  await Promise.all([
    manager.hydrateTimelineFromProvider(agent.id),
    manager.hydrateTimelineFromProvider(agent.id, { broadcast: true }),
  ]);
  expect(texts(manager, agent.id)).toEqual(["old question", "old answer"]);
  await manager.closeAgent(agent.id);
});

test("a plugin engine is asked for its history on a new chat, not on a throwaway session", async () => {
  const opens: string[] = [];
  let emit: (event: ProviderEvent) => void = () => {};
  const registry = new PluginAgentClientRegistry(logger);
  registry.replace([
    {
      id: "some-engine",
      label: "Some engine",
      connect: async () => ({
        version: 1,
        capabilities: ["prompt.message", "session.persistence"],
        onEvent: (listener: (event: ProviderEvent) => void) => {
          emit = listener;
          return () => {};
        },
        async send(input: ProviderInput) {
          if (input.type === "session.close")
            emit({ type: "request.completed", requestId: input.requestId });
          if (input.type === "catalog")
            emit({
              type: "catalog",
              requestId: input.requestId,
              catalog: { models: [], modes: [], thinkingOptions: [] },
            });
          if (input.type !== "session.open") return;
          opens.push(input.history);
          const { sessionId, requestId } = input;
          emit({
            type: "session.opened",
            requestId,
            sessionId,
            capabilities: ["prompt.message", "session.persistence"],
            restoration: "core",
            persistence: { version: 1, data: { bot: "kit" } },
            cwd: input.config.cwd,
          });
          if (input.history === "replay")
            emit({
              type: "timeline.item",
              sessionId,
              timestamp: "2026-01-01T00:00:00.000Z",
              item: { type: "assistant_message", id: "m-1", text: "old answer" },
            });
          emit({ type: "session.ready", requestId, sessionId });
        },
        close: async () => {},
      }),
    } as never,
  ]);
  const manager = new AgentManager({ clients: registry.clients(), logger });
  const agent = await manager.createAgent({ provider: "some-engine", cwd: root }, undefined, {});
  expect(texts(manager, agent.id)).toEqual(["old answer"]);
  const side = await manager.createAgent({ provider: "some-engine", cwd: root }, undefined, {
    persistSession: false,
  });
  expect(texts(manager, side.id)).toEqual([]);
  expect(opens).toEqual(["replay", "skip"]);
  await manager.closeAgent(agent.id);
  await manager.closeAgent(side.id);
  await registry.shutdown();
});
