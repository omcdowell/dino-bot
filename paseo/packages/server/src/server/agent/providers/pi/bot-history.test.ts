import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import pino from "pino";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { AgentSession, AgentStreamEvent } from "../../agent-sdk-types.js";
import { PiRpcAgentClient } from "./agent.js";
import type {
  AgentHistoryPage,
  AgentHistoryRow,
  AgentHistorySelector,
} from "../../agent-history.js";
import type { BotHidden, BotLog } from "./bot-history.js";
import { IdleParkedSession } from "./idle-park.js";
import { FakePi } from "./test-utils/fake-pi.js";

interface LogEntry {
  kind: "user" | "talk";
  text: string;
  receipt?: string;
}

/** The bots plugin's log reader, over a log in memory: leaves out the hidden ranges. */
class FakeBotLog implements BotLog {
  readonly bots: string[] = [];
  broken = false;

  constructor(readonly entries: LogEntry[]) {}

  private rows(bot: string, hidden: BotHidden): AgentHistoryRow[] {
    this.bots.push(bot);
    const shown = (i: number) => !hidden.some(([from, to]) => i >= from && i < to);
    return this.entries.flatMap((entry, i): AgentHistoryRow[] =>
      shown(i)
        ? [
            {
              item:
                entry.kind === "user"
                  ? {
                      type: "user_message",
                      messageId: `m-${i}`,
                      text: entry.text,
                      ...(entry.receipt ? { clientMessageId: entry.receipt } : {}),
                    }
                  : { type: "assistant_message", messageId: `m-${i}`, text: entry.text },
              timestamp: new Date(Date.UTC(2026, 0, 1, 0, i)).toISOString(),
              position: { start: i + 1, end: i + 1 },
            },
          ]
        : [],
    );
  }

  async search(bot: string, { query }: { query: string }, hidden: BotHidden) {
    return this.rows(bot, hidden)
      .toReversed()
      .flatMap(({ item }) =>
        (item.type === "user_message" || item.type === "assistant_message") &&
        item.text.includes(query)
          ? [
              {
                role: item.type === "user_message" ? ("user" as const) : ("assistant" as const),
                text: item.text,
              },
            ]
          : [],
      );
  }

  async readPage(
    bot: string,
    select: AgentHistorySelector,
    hidden: BotHidden,
  ): Promise<AgentHistoryPage> {
    if (this.broken) throw new Error("the plugin is off");
    const all = this.rows(bot, hidden);
    if ("ids" in select) {
      const rows = all.filter(
        ({ item }) => "messageId" in item && select.ids.includes(item.messageId ?? ""),
      );
      return { rows, older: false, newer: false };
    }
    if ("after" in select) {
      const later = all.filter((row) => row.position.start > select.after);
      const rows = later.slice(0, select.limit);
      return { rows, older: later.length < all.length, newer: rows.length < later.length };
    }
    const { before } = select;
    const earlier = before === null ? all : all.filter((row) => row.position.start < before);
    const rows = earlier.slice(-select.limit);
    return { rows, older: rows.length < earlier.length, newer: earlier.length < all.length };
  }
}

let root: string;
let bot: string;

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "paseo-bot-history-"));
  bot = path.join(root, "kit");
  mkdirSync(bot);
  vi.stubEnv("PASEO_BOTS_ROOT", root);
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

const LOG: LogEntry[] = [
  { kind: "user", text: "asked on another engine", receipt: "r-0" },
  { kind: "talk", text: "answered on another engine" },
  { kind: "user", text: "asked on pi", receipt: "r-2" },
  { kind: "talk", text: "answered on pi" },
];

function clientFor(pi: FakePi, log: BotLog | undefined): PiRpcAgentClient {
  return new PiRpcAgentClient({
    logger: pino({ level: "silent" }),
    runtime: pi,
    ...(log === undefined ? {} : { botLog: log }),
  });
}

/** Pi's own session: only the turns since the bot came to pi. */
function piSessionHasTheLastTurn(pi: FakePi): void {
  const session = pi.latestSession();
  session.messages = [
    { role: "user", content: "asked on pi" },
    { role: "assistant", content: [{ type: "text", text: "answered on pi" }] },
  ];
  session.treeUserEntries = [
    { id: "entry-1", parentId: "entry-0", text: "asked on pi", receipt: "r-2" },
  ];
  session.contextUserEntries = session.treeUserEntries;
}

async function open(log: BotLog | undefined, cwd = bot) {
  const pi = new FakePi();
  const client = clientFor(pi, log);
  const session = await client.createSession({ provider: "pi", cwd });
  piSessionHasTheLastTurn(pi);
  return { pi, client, session };
}

async function history(session: AgentSession): Promise<AgentStreamEvent[]> {
  const events: AgentStreamEvent[] = [];
  for await (const event of session.streamHistory()) events.push(event);
  return events;
}

async function texts(session: AgentSession): Promise<string[]> {
  return (await history(session)).flatMap((event) =>
    event.type === "timeline" && "text" in event.item ? [event.item.text] : [],
  );
}

describe("a bot's pi chat", () => {
  test("replays the bot's log, each message once, with its time and place in the log", async () => {
    const { session } = await open(new FakeBotLog(LOG));

    const events = await history(session);

    expect(events.map((event) => event.type === "timeline" && event.item)).toMatchObject(
      LOG.map(({ text }, i) => ({ messageId: `m-${i}`, text })),
    );
    expect(events[2]).toMatchObject({
      provider: "pi",
      timestamp: "2026-01-01T00:02:00.000Z",
      position: { start: 3, end: 3 },
    });
  });

  test("opens on the newest page and reads older rows when asked", async () => {
    const log = new FakeBotLog(
      Array.from({ length: 450 }, (_, i) => ({ kind: "talk" as const, text: `line ${i}` })),
    );
    const { session } = await open(log);

    const opened = await texts(session);
    expect([opened.length, opened[0], opened.at(-1)]).toEqual([200, "line 250", "line 449"]);
    expect(session.hasOlderHistory?.()).toBe(true);

    const page = await session.readHistoryPage?.({ before: 251, limit: 250 });
    expect(page?.rows.map((row) => row.position.start)).toEqual(
      Array.from({ length: 250 }, (_, i) => i + 1),
    );
    expect(page?.older).toBe(false);
  });

  test("shows a new pi session under the same chat with the same history", async () => {
    const log = new FakeBotLog(LOG);
    const { client, session } = await open(log);
    const handle = session.describePersistence()!;

    const resumed = await client.resumeSession({ ...handle, nativeHandle: "/sessions/new.jsonl" });

    expect(await texts(resumed)).toEqual(LOG.map((entry) => entry.text));
  });

  test("replays the log while pi is parked, without starting it", async () => {
    const { pi, session } = await open(new FakeBotLog(LOG));
    pi.latestSession().state.sessionFile = "/sessions/kit.jsonl";
    expect(session).toBeInstanceOf(IdleParkedSession);
    const parked = session as unknown as IdleParkedSession;
    expect(await parked.parkIfIdle()).toBe(true);
    const launches = pi.recordedLaunches.length;

    expect(await texts(session)).toEqual(LOG.map((entry) => entry.text));
    expect(await session.readHistoryPage?.({ ids: ["m-1"] })).toMatchObject({
      rows: [{ item: { text: "answered on another engine" } }],
    });
    expect([parked.parked, pi.recordedLaunches.length]).toEqual([true, launches]);
  });

  test("falls back to pi's session when nothing can read logs", async () => {
    const { session } = await open({ readPage: async () => null, search: async () => null });
    expect(await texts(session)).toEqual(["asked on pi", "answered on pi"]);
    expect(session.hasOlderHistory?.()).toBe(false);
  });

  test("does not pass pi's session for the history when the log fails to read", async () => {
    const log = new FakeBotLog(LOG);
    const { session } = await open(log);
    log.broken = true;
    await expect(texts(session)).rejects.toThrow("the plugin is off");
    log.broken = false;
    expect(await texts(session)).toHaveLength(4);
  });

  test("is searched in the bot's log, a pi agent that is not a bot in its session", async () => {
    const log = new FakeBotLog(LOG);
    const { client, session } = await open(log);
    const handle = session.describePersistence()!;
    expect(await client.searchStoredMessages(handle, { query: "another" })).toEqual([
      { role: "assistant", text: "answered on another engine" },
      { role: "user", text: "asked on another engine" },
    ]);
    const plain = await open(undefined);
    expect(
      await plain.client.searchStoredMessages(plain.session.describePersistence()!, { query: "a" }),
    ).toBeNull();
  });

  test("a pi agent that is not a bot replays its own session", async () => {
    const worker = path.join(bot, "worktree");
    mkdirSync(worker);
    const log = new FakeBotLog(LOG);
    for (const { session } of [await open(log, worker), await open(undefined, bot)]) {
      expect(await texts(session)).toEqual(["asked on pi", "answered on pi"]);
      expect(session.hasOlderHistory).toBeUndefined();
      expect(session.readHistoryPage).toBeUndefined();
      expect(session.describePersistence()?.metadata).not.toHaveProperty(
        "pluginProviderPersistence",
      );
    }
    expect(log.bots).toEqual([]);
  });
});

describe("rewinding a bot's pi chat", () => {
  test("a message replayed from the log rewinds pi's tree and hides the log from it on", async () => {
    const { pi, client, session } = await open(new FakeBotLog(LOG));

    await session.revertConversation?.({ messageId: "m-2" });

    expect(pi.latestSession().treeNavigationRequests).toEqual(["entry-1"]);
    const kept = ["asked on another engine", "answered on another engine"];
    expect(await texts(session)).toEqual(kept);
    const resumed = await client.resumeSession({
      ...session.describePersistence()!,
      nativeHandle: "/sessions/kit.jsonl",
    });
    expect(await texts(resumed)).toEqual(kept);
  });

  test("a message pi added live is found in the log by its receipt", async () => {
    const { pi, session } = await open(new FakeBotLog(LOG));

    await session.revertConversation?.({ messageId: "entry-1" });

    expect(pi.latestSession().treeNavigationRequests).toEqual(["entry-1"]);
    expect(await texts(session)).toHaveLength(2);
  });

  test("a message from before the bot came to pi only hides the log", async () => {
    const { pi, session } = await open(new FakeBotLog(LOG));

    await session.revertConversation?.({ messageId: "m-0" });

    expect(pi.latestSession().treeNavigationRequests).toEqual([]);
    expect(await texts(session)).toEqual([]);
  });

  test("what is said after a rewind shows; a second rewind keeps the first hidden", async () => {
    const log = new FakeBotLog([...LOG]);
    const { session } = await open(log);
    await session.revertConversation?.({ messageId: "m-2" });
    log.entries.push(
      { kind: "user", text: "asked again" },
      { kind: "talk", text: "answered again" },
    );
    expect((await texts(session)).slice(2)).toEqual(["asked again", "answered again"]);

    await session.revertConversation?.({ messageId: "m-4" });

    expect(await texts(session)).toHaveLength(2);
  });

  test("a message in neither place is refused and nothing is hidden", async () => {
    const { session } = await open(new FakeBotLog(LOG));
    await expect(session.revertConversation?.({ messageId: "gone" })).rejects.toThrow(
      "not in the bot's history",
    );
    expect(await texts(session)).toHaveLength(4);
  });
});
