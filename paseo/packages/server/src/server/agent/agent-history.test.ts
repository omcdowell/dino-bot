import { afterEach, describe, expect, test } from "vitest";
import {
  AgentHistoryReader,
  readBotHistoryPage,
  searchBotHistory,
  setBotHistoryClients,
  type AgentHistoryPage,
  type AgentHistoryRow,
  type AgentHistorySelector,
  type BotHistoryClient,
} from "./agent-history.js";
import { InMemoryAgentTimelineStore } from "./agent-timeline-store.js";
import type {
  AgentTimelineFetchOptions,
  AgentTimelineFetchResult,
} from "./agent-timeline-store-types.js";
import { searchHistory } from "./chat-search/index.js";

const AGENT = "agent";

/** A log of `rows` rows, two positions each: a prompt, then two calls, over and over. */
function log(rows: number): AgentHistoryRow[] {
  return Array.from({ length: rows }, (_, k) => ({
    item:
      k % 3 === 0
        ? { type: "user_message" as const, text: `prompt ${k}`, messageId: `m-${k}` }
        : {
            type: "tool_call" as const,
            callId: `m-${k}`,
            name: "Bash",
            status: "completed" as const,
            error: null,
            detail: { type: "unknown" as const, input: null, output: null },
          },
    timestamp: "2026-01-01T00:00:00.000Z",
    position: { start: k * 2 + 1, end: k * 2 + 2 },
  }));
}

function setup(total: number, loaded: number) {
  const rows = log(total);
  const asked: AgentHistorySelector[] = [];
  const store = new InMemoryAgentTimelineStore();
  const open = (from: number) => {
    store.delete(AGENT);
    store.initialize(AGENT);
    for (const { item, timestamp, position } of rows.slice(from)) {
      store.append(AGENT, item, { timestamp, position });
    }
  };
  open(total - loaded);
  const reader = new AgentHistoryReader(store, AGENT, {
    hasOlderHistory: () => loaded < total,
    async readHistoryPage(select): Promise<AgentHistoryPage> {
      asked.push(select);
      if ("ids" in select) {
        const found = rows.filter(({ item }) =>
          select.ids.includes(
            item.type === "tool_call" ? item.callId : (item as { messageId: string }).messageId,
          ),
        );
        return { rows: found, older: false, newer: false };
      }
      if ("after" in select) {
        const later = rows.filter(
          (row) =>
            row.position.start > select.after &&
            (!select.roles || row.item.type === "user_message"),
        );
        const page = later.slice(0, select.limit);
        return { rows: page, older: false, newer: later.length > page.length };
      }
      const earlier = rows.filter((row) => row.position.start < (select.before ?? Infinity));
      return {
        rows: earlier.slice(-select.limit),
        older: earlier.length > select.limit,
        newer: select.before !== null,
      };
    },
  });
  return { store, reader, asked, open, epoch: () => store.getEpoch(AGENT) };
}

const starts = (page: AgentTimelineFetchResult) =>
  page.rows.map((row) => (row as unknown as { seqStart: number }).seqStart);

/** Scrolls up as the installed app does: `before` the first cursor while the daemon says there is more. */
async function scrollUp(reader: AgentHistoryReader, limit: number): Promise<number[]> {
  let page = await reader.fetch({ direction: "tail", limit });
  const seen = starts(page);
  while (page.hasOlder) {
    const options: AgentTimelineFetchOptions = {
      direction: "before",
      cursor: { epoch: page.epoch, seq: page.startSeq! },
      limit,
    };
    page = await reader.fetch(options);
    expect(page).toMatchObject({ reset: false, gap: false, staleCursor: false });
    expect(page.rows.length).toBeGreaterThan(0);
    seen.unshift(...starts(page));
  }
  return seen;
}

const everyStart = (total: number) => Array.from({ length: total }, (_, k) => k * 2 + 1);

describe("a chat's history below its loaded rows", () => {
  test("a newest page has the rows recorded while the log was read", async () => {
    const { reader, store } = setup(100, 5);
    const reading = reader.fetch({ direction: "tail", limit: 6 });
    for (const text of ["one", "two"]) store.append(AGENT, { type: "user_message", text });
    const page = await reading;
    expect(starts(page)).toEqual([...everyStart(100).slice(-6), 201, 202]);
    expect(page).toMatchObject({ startSeq: 189, endSeq: 202, hasOlder: true, hasNewer: false });
  });

  test.each([1, 7, 40])("scrolls up to the first entry, no row twice (page %i)", async (limit) => {
    const { reader, store } = setup(100, 20);
    expect(await scrollUp(reader, limit)).toEqual(everyStart(100));
    expect(store.rowCount(AGENT)).toBe(20);
  });

  test("opening reads nothing from the log and says there is more", async () => {
    const { reader, asked } = setup(100, 20);
    const page = await reader.fetch({ direction: "tail", limit: 20 });
    expect(page).toMatchObject({ hasOlder: true, startSeq: 161, endSeq: 200 });
    expect(asked).toEqual([]);
  });

  test("a page across the border has the loaded rows once", async () => {
    const { reader, epoch } = setup(100, 20);
    const page = await reader.fetch({
      direction: "before",
      cursor: { epoch: epoch(), seq: 165 },
      limit: 6,
    });
    expect(starts(page)).toEqual([153, 155, 157, 159, 161, 163]);
  });

  test("a live row's seq is never taken for a log position", async () => {
    const { reader, store, asked, epoch } = setup(100, 20);
    for (let k = 0; k < 5; k++) store.append(AGENT, { type: "reasoning", text: `live ${k}` });
    store.append(AGENT, { type: "user_message", text: "live prompt" });
    const page = await reader.fetch({
      direction: "after",
      cursor: { epoch: epoch(), seq: 200 },
      limit: 0,
    });
    expect(page.startSeq).toBe(201);
    const back = await reader.fetch({
      direction: "before",
      cursor: { epoch: epoch(), seq: 201 },
      limit: 3,
    });
    expect(starts(back)).toEqual([195, 197, 199]);
    expect(asked).toEqual([]);
  });

  test("catching up from an old row goes on through the log into the loaded rows", async () => {
    const { reader, epoch } = setup(100, 20);
    let seq = 100;
    const seen: number[] = [];
    for (let more = true; more; ) {
      const page = await reader.fetch({
        direction: "after",
        cursor: { epoch: epoch(), seq },
        limit: 30,
      });
      expect(page).toMatchObject({ reset: false, gap: false });
      seen.push(...starts(page));
      seq = page.endSeq!;
      more = page.hasNewer;
    }
    expect(seen).toEqual(everyStart(100).slice(50));
  });

  test("after a rewind the new epoch starts from log positions; the old cursor resets", async () => {
    const { reader, open, epoch } = setup(100, 20);
    const old = epoch();
    open(90);
    const page = await reader.fetch({
      direction: "before",
      cursor: { epoch: old, seq: 161 },
      limit: 40,
    });
    expect(page).toMatchObject({ reset: true, staleCursor: true });
    expect(await scrollUp(reader, 40)).toEqual(everyStart(100));
  });

  test("full rows of an old call come from the log, by id and by seq", async () => {
    const { reader } = setup(100, 20);
    const { rows, missing } = await reader.bodies({
      callIds: ["m-4", "m-98", "gone"],
      seqs: [[5, 6]],
    });
    expect(rows.map((row) => row.seqStart).sort((a, b) => a - b)).toEqual([5, 9, 197]);
    expect(missing).toEqual(["gone"]);
  });

  test("search finds a message at the start and keeps none of the log", async () => {
    const { reader, store } = setup(3000, 20);
    const found = await searchHistory(reader.messages(), "prompt");
    expect(found.locations[0]).toMatchObject({ seq: 2, role: "user" });
    expect(found.nextCursor).not.toBeNull();
    const next = await searchHistory(
      reader.messages(found.nextCursor!),
      "prompt",
      found.nextCursor!,
    );
    expect(next.locations[0]!.seq).toBeGreaterThan(found.nextCursor!);
    expect(store.rowCount(AGENT)).toBe(20);
  });

  test("a fork at an old message gets the rows up to it", async () => {
    const { reader } = setup(100, 20);
    const rows = await reader.rowsUpTo({ messageId: "m-9" });
    expect(rows.at(-1)!.seqStart).toBe(19);
    expect(rows[0]!.seqStart).toBe(1);
  });

  test("a provider without older history is served from the timeline alone", async () => {
    const { reader, asked } = setup(20, 20);
    expect(await scrollUp(reader, 7)).toEqual(everyStart(20));
    expect(asked).toEqual([]);
  });
});

describe("a bot's log without its own provider", () => {
  afterEach(() => setBotHistoryClients([]));

  const client = (provider: string, over: Partial<BotHistoryClient>): BotHistoryClient => ({
    provider,
    readHistoryPage: async () => null,
    searchStoredMessages: async () => null,
    ...over,
  });

  test("null when no provider can read or search", async () => {
    setBotHistoryClients([client("other", {})]);
    expect(await readBotHistoryPage("bot", { before: null, limit: 10 })).toBeNull();
    expect(await searchBotHistory("bot", { query: "x" })).toBeNull();
  });

  test("the next provider answers when one cannot; hidden ranges go along", async () => {
    const handles: unknown[] = [];
    setBotHistoryClients([
      client("other", {}),
      client("broken", {
        searchStoredMessages: async () => {
          throw new Error("broken");
        },
      }),
      client("bots", {
        searchStoredMessages: async (handle, { query, limit }) => {
          handles.push(handle.metadata);
          return [{ role: "user", text: `${query} ${limit}` }];
        },
      }),
    ]);
    expect(await searchBotHistory("bot", { query: "x", limit: 1 }, [[3, 5]])).toEqual([
      { role: "user", text: "x 1" },
    ]);
    expect(handles).toEqual([
      { pluginProviderPersistence: { version: 1, data: { bot: "bot", hidden: [[3, 5]] } } },
    ]);
  });

  test("a cancelled search stops instead of asking the next provider", async () => {
    const abort = new AbortController();
    let asked = 0;
    setBotHistoryClients([
      client("first", {
        searchStoredMessages: async () => {
          abort.abort();
          throw new Error("cancelled");
        },
      }),
      client("second", {
        searchStoredMessages: async () => {
          asked += 1;
          return [];
        },
      }),
    ]);
    await expect(searchBotHistory("bot", { query: "x", signal: abort.signal })).rejects.toThrow();
    expect(asked).toBe(0);
  });
});
