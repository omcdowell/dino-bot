/** A chat's older history through a real plugin provider: opening, scrolling up, rewinding, and a provider switched off. */
import type {
  ProviderEvent,
  ProviderHistoryRow,
  ProviderInput,
  ProviderRegistration,
} from "@getpaseo/plugin/server/provider";
import { expect, test } from "vitest";
import { createTestLogger } from "../../test-utils/test-logger.js";
import { readBotHistoryPage, searchBotHistory } from "./agent-history.js";
import { AgentManager, type AgentManagerEvent } from "./agent-manager.js";
import type { AgentTimelineFetchResult } from "./agent-timeline-store-types.js";
import { PluginAgentClientRegistry } from "./plugin-provider.js";
import { buildProviderRegistry } from "./provider-registry.js";

const ID = "log-provider";
const CAPABILITIES = [
  "prompt.message",
  "session.persistence",
  "session.revert.conversation",
  "session.search",
  "session.history",
] as const;

/** A provider over a log of `total` messages that replays the newest `replay`; a rewind cuts the log. */
function logProvider(total: number, replay: number) {
  let rows: ProviderHistoryRow[] = Array.from({ length: total }, (_, i) => ({
    item: {
      type: i % 2 ? ("assistant_message" as const) : ("user_message" as const),
      id: `m-${i}`,
      text: `message ${i}`,
      revertToken: { entry: i },
    },
    timestamp: new Date(Date.UTC(2026, 0, 1, 0, 0, i)).toISOString(),
    position: { start: i + 1, end: i + 1 },
  }));
  const inputs: ProviderInput[] = [];
  const registration: ProviderRegistration = {
    id: ID,
    label: "Log",
    // Its engine is not installed: the log is read all the same.
    status: async () => ({ available: false, message: "engine not found" }),
    async connect() {
      let listener: ((event: ProviderEvent) => void) | null = null;
      const emit = (event: ProviderEvent) => listener?.(event);
      return {
        version: 1,
        capabilities: CAPABILITIES,
        async send(input) {
          inputs.push(input);
          if (input.type === "session.open") {
            const { requestId, sessionId } = input;
            emit({
              type: "session.opened",
              requestId,
              sessionId,
              capabilities: CAPABILITIES,
              restoration: "core",
              persistence: { version: 1, data: { bot: "kit" } },
              cwd: input.config.cwd,
            });
            for (const row of rows.slice(-replay))
              emit({ type: "timeline.item", sessionId, ...row });
            emit({ type: "session.ready", requestId, sessionId, older: rows.length > replay });
          } else if (input.type === "session.history") {
            const { select, requestId } = input;
            let found = rows;
            let page = rows;
            if ("ids" in select) page = rows.filter(({ item }) => select.ids.includes(item.id));
            else if ("after" in select) {
              found = rows.filter((row) => row.position.start > select.after);
              page = found.slice(0, select.limit);
            } else {
              found = rows.filter((row) => row.position.start < (select.before ?? Infinity));
              page = found.slice(-select.limit);
            }
            const more = found.length > page.length;
            const older = "before" in select && more;
            emit({
              type: "session.history",
              requestId,
              page: { rows: page, older, newer: "after" in select && more },
            });
          } else if (input.type === "session.search") {
            const messages = rows.flatMap(({ item }) =>
              item.type === "user_message" && item.text.includes(input.query)
                ? [{ role: "user" as const, text: item.text }]
                : [],
            );
            emit({ type: "session.search", requestId: input.requestId, messages });
          } else if (input.type === "session.revert") {
            rows = rows.slice(0, (input.token as { entry: number }).entry);
            emit({ type: "request.completed", requestId: input.requestId });
          } else if (input.type === "session.close") {
            emit({ type: "session.closed", sessionId: input.sessionId });
            emit({ type: "request.completed", requestId: input.requestId });
          } else if ("requestId" in input) {
            emit({ type: "request.completed", requestId: input.requestId });
          }
        },
        onEvent(next) {
          listener = next;
          return () => {
            listener = null;
          };
        },
        async close() {},
      };
    },
  };
  return { registration, inputs };
}

async function openChat(total: number, replay: number) {
  const logger = createTestLogger();
  const { registration, inputs } = logProvider(total, replay);
  const plugins = new PluginAgentClientRegistry(logger);
  plugins.replace([{ ...registration, status: undefined }]);
  const registry = buildProviderRegistry(logger, { pluginProviders: plugins.definitions() });
  const manager = new AgentManager({
    logger,
    clients: { [ID]: registry[ID].createClient(logger) },
    providerDefinitions: { [ID]: registry[ID] },
  });
  const persistence = { version: 1, data: { bot: "kit" } };
  const agent = await manager.resumeAgentFromPersistence(
    {
      provider: ID,
      sessionId: `plugin:${JSON.stringify(persistence)}`,
      metadata: { pluginProviderPersistence: persistence },
    },
    { cwd: "/tmp" },
  );
  await manager.hydrateTimelineFromProvider(agent.id);
  return { manager, id: agent.id, inputs, shutdown: () => plugins.shutdown() };
}

const texts = (page: AgentTimelineFetchResult) =>
  page.rows.map(({ item }) => ("text" in item ? item.text : item.type));

async function wholeChat(manager: AgentManager, id: string): Promise<string[]> {
  let page = await manager.fetchTimelinePage(id, { direction: "tail", limit: 40 });
  const seen = texts(page);
  while (page.hasOlder) {
    page = await manager.fetchTimelinePage(id, {
      direction: "before",
      cursor: { epoch: page.epoch, seq: page.startSeq! },
      limit: 40,
    });
    seen.unshift(...texts(page));
  }
  return seen;
}

const messages = (count: number) => Array.from({ length: count }, (_, i) => `message ${i}`);

test("a chat scrolls up from its opening replay to the start of the provider's log", async () => {
  const chat = await openChat(500, 60);
  expect(chat.inputs.some((input) => input.type === "session.history")).toBe(false);
  expect(await wholeChat(chat.manager, chat.id)).toEqual(messages(500));
  expect(chat.manager.getTimeline(chat.id)).toHaveLength(60);
  await chat.shutdown();
});

test("a rewind to a message from an older page: the chat ends there, and still scrolls to the start", async () => {
  const chat = await openChat(500, 60);
  const before = chat.manager.fetchTimeline(chat.id).epoch;
  await chat.manager.rewind(chat.id, "m-300", "conversation");
  expect(chat.inputs.find((input) => input.type === "session.revert")).toMatchObject({
    token: { entry: 300 },
  });
  expect(chat.manager.fetchTimeline(chat.id).epoch).not.toBe(before);
  expect(await wholeChat(chat.manager, chat.id)).toEqual(messages(300));
  await chat.shutdown();
});

test("a reloaded chat's clients are told once to fetch its newest page, and get no replayed row live", async () => {
  const { manager, id, shutdown } = await openChat(500, 60);
  const events: AgentManagerEvent[] = [];
  manager.subscribe((event) => events.push(event), { agentId: id, replayState: false });
  const changes = () =>
    events
      .splice(0)
      .filter((event) => event.type === "timeline_replacement" || event.type === "agent_stream");
  const reload = async (options?: { broadcast: boolean }) => {
    const before = manager.fetchTimeline(id).epoch;
    await manager.reloadAgentSession(id, undefined, { rehydrateFromDisk: true });
    expect(changes()).toEqual([]);
    await manager.hydrateTimelineFromProvider(id, options);
    const { epoch } = manager.fetchTimeline(id);
    expect(epoch).not.toBe(before);
    expect(changes()).toEqual([{ type: "timeline_replacement", agentId: id, epoch }]);
    return epoch;
  };
  const epoch = await reload({ broadcast: true });
  await manager.appendTimelineItem(id, { type: "assistant_message", text: "live" });
  expect(changes()).toEqual([expect.objectContaining({ type: "agent_stream", seq: 501, epoch })]);
  // A load nobody asked to broadcast: another device may show the chat.
  await reload();
  await manager.hydrateTimelineFromProvider(id, { broadcast: true });
  expect(changes()).toEqual([]);
  expect(await wholeChat(manager, id)).toEqual(messages(500));
  await manager.rewind(id, "m-300", "conversation");
  expect(changes()).toHaveLength(1);
  await shutdown();
});

test("a rewind to the oldest replayed message shows the page before it", async () => {
  const chat = await openChat(500, 60);
  await chat.manager.rewind(chat.id, "m-440", "conversation");
  expect(await wholeChat(chat.manager, chat.id)).toEqual(messages(440));
  await chat.shutdown();
});

test("a bot's log is read and searched with its provider switched off and its engine not installed", async () => {
  const logger = createTestLogger();
  const { registration, inputs } = logProvider(500, 60);
  const plugins = new PluginAgentClientRegistry(logger);
  plugins.replace([registration]);
  const registry = buildProviderRegistry(logger, {
    pluginProviders: plugins.definitions(),
    providerOverrides: { [ID]: { enabled: false } },
  });
  expect(registry[ID].enabled).toBe(false);
  const page = await readBotHistoryPage("kit", { before: 11, limit: 5 });
  expect(page!.rows.map((row) => row.position.start)).toEqual([6, 7, 8, 9, 10]);
  expect(await searchBotHistory("kit", { query: "message 4", limit: 1 })).toContainEqual({
    role: "user",
    text: "message 4",
  });
  expect(inputs.map((input) => input.type)).toEqual(["session.history", "session.search"]);
  await plugins.shutdown();
  plugins.replace([]);
  expect(await searchBotHistory("kit", { query: "message 4" })).toBeNull();
});
