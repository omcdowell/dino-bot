import { expect, it } from "vitest";
import {
  chatHistoryKey,
  searchChats,
  type ChatSearchCandidate,
  type SearchableMessage,
} from "./chats.js";

function chat(
  id: string,
  options: Partial<ChatSearchCandidate> & { messages?: SearchableMessage[] } = {},
): ChatSearchCandidate & { messages: SearchableMessage[] } {
  return {
    id,
    title: options.title ?? null,
    labels: options.labels ?? { bot: "some-bot" },
    archivedAt: options.archivedAt ?? null,
    lastActivityAt: options.lastActivityAt ?? "2026-12-01T00:00:00Z",
    historyKey: options.historyKey ?? null,
    messages: options.messages ?? [],
  };
}

function reader(chats: Array<ChatSearchCandidate & { messages: SearchableMessage[] }>) {
  const reads: string[] = [];
  return {
    reads,
    readMessages: async (candidate: ChatSearchCandidate) => {
      reads.push(candidate.id);
      return chats.find((entry) => entry.id === candidate.id)?.messages ?? null;
    },
  };
}

it("finds active and archived chats by message text, archived ranked after active", async () => {
  const chats = [
    chat("archived-new", {
      archivedAt: "2026-11-30T00:00:00Z",
      lastActivityAt: "2026-11-30T00:00:00Z",
      messages: [{ role: "user", text: "the zebra crossing plan" }],
    }),
    chat("active-old", {
      lastActivityAt: "2026-10-01T00:00:00Z",
      messages: [{ role: "assistant", text: "A **zebra** appears" }],
    }),
    chat("no-hit", { messages: [{ role: "user", text: "nothing here" }] }),
  ];
  const { readMessages } = reader(chats);
  const result = await searchChats({
    candidates: chats,
    query: "zebra",
    nameLabel: "bot",
    includeArchived: true,
    readMessages,
  });
  expect(result.hits.map((hit) => [hit.agentId, hit.match, hit.archived])).toEqual([
    ["active-old", "message", false],
    ["archived-new", "message", true],
  ]);
  expect(result.hits[0]!.snippet).toBe("A zebra appears");
  expect(result.hits[1]!.snippet).toBe("the zebra crossing plan");
  expect(result.nextCursor).toBeNull();
});

it("leaves archived chats out unless asked", async () => {
  const chats = [
    chat("archived", {
      archivedAt: "2026-11-30T00:00:00Z",
      messages: [{ role: "user", text: "zebra" }],
    }),
  ];
  const { readMessages, reads } = reader(chats);
  const result = await searchChats({
    candidates: chats,
    query: "zebra",
    nameLabel: "bot",
    includeArchived: false,
    readMessages,
  });
  expect(result.hits).toEqual([]);
  expect(reads).toEqual([]);
});

it("ranks title and bot-name hits above message hits, and does not read history for them", async () => {
  const chats = [
    chat("body", {
      lastActivityAt: "2026-12-02T00:00:00Z",
      messages: [{ role: "user", text: "ask tweety about it" }],
    }),
    chat("by-name", {
      title: "Morning chat",
      labels: { bot: "tweety-bird" },
      lastActivityAt: "2026-11-01T00:00:00Z",
    }),
    chat("by-title", { title: "Tweety plans", lastActivityAt: "2026-10-01T00:00:00Z" }),
  ];
  const { readMessages, reads } = reader(chats);
  const result = await searchChats({
    candidates: chats,
    query: "tweety",
    nameLabel: "bot",
    includeArchived: true,
    readMessages,
  });
  expect(result.hits.map((hit) => [hit.agentId, hit.match])).toEqual([
    ["by-name", "name"],
    ["by-title", "title"],
    ["body", "message"],
  ]);
  expect(reads).toEqual(["body"]);
});

it("matches a multi-word bot name against the hyphenated label", async () => {
  const chats = [chat("fc", { title: "Chat", labels: { bot: "the-fat-controller" } })];
  const result = await searchChats({
    candidates: chats,
    query: "fat controller",
    nameLabel: "bot",
    includeArchived: true,
    readMessages: async () => null,
  });
  expect(result.hits.map((hit) => [hit.agentId, hit.match, hit.name])).toEqual([
    ["fc", "name", "the-fat-controller"],
  ]);
});

it("only searches chats that carry the name label", async () => {
  const chats = [
    chat("bot-chat", { title: "zebra" }),
    { ...chat("plain-agent", { title: "zebra" }), labels: {} },
  ];
  const result = await searchChats({
    candidates: chats,
    query: "zebra",
    nameLabel: "bot",
    includeArchived: true,
    readMessages: async () => null,
  });
  expect(result.hits.map((hit) => hit.agentId)).toEqual(["bot-chat"]);
});

it("pages by chat and resumes from the cursor without repeats", async () => {
  const chats = Array.from({ length: 5 }, (_, index) =>
    chat(`c${index}`, {
      lastActivityAt: `2026-11-0${9 - index}T00:00:00Z`,
      messages: [{ role: "user", text: "zebra" }],
    }),
  );
  const first = await searchChats({
    candidates: chats,
    query: "zebra",
    nameLabel: "bot",
    includeArchived: true,
    limit: 2,
    readMessages: reader(chats).readMessages,
  });
  expect(first.hits.map((hit) => hit.agentId)).toEqual(["c0", "c1"]);
  expect(first.nextCursor).toBe(2);
  const second = await searchChats({
    candidates: chats,
    query: "zebra",
    nameLabel: "bot",
    includeArchived: true,
    limit: 2,
    cursor: first.nextCursor!,
    readMessages: reader(chats).readMessages,
  });
  expect(second.hits.map((hit) => hit.agentId)).toEqual(["c2", "c3"]);
  const third = await searchChats({
    candidates: chats,
    query: "zebra",
    nameLabel: "bot",
    includeArchived: true,
    limit: 2,
    cursor: second.nextCursor!,
    readMessages: reader(chats).readMessages,
  });
  expect(third.hits.map((hit) => hit.agentId)).toEqual(["c4"]);
  expect(third.nextCursor).toBeNull();
});

it("stops when cancelled", async () => {
  const controller = new AbortController();
  const chats = [
    chat("a", { messages: [{ role: "user", text: "zebra" }] }),
    chat("b", { messages: [{ role: "user", text: "zebra" }] }),
  ];
  await expect(
    searchChats({
      candidates: chats,
      query: "zebra",
      nameLabel: "bot",
      includeArchived: true,
      signal: controller.signal,
      readMessages: async (candidate) => {
        controller.abort();
        return chats.find((entry) => entry.id === candidate.id)!.messages;
      },
    }),
  ).rejects.toThrow(/cancelled/);
});

it("returns nothing for a blank query", async () => {
  const result = await searchChats({
    candidates: [chat("a", { title: "x" })],
    query: "   ",
    nameLabel: "bot",
    includeArchived: true,
    readMessages: async () => null,
  });
  expect(result).toEqual({ hits: [], nextCursor: null });
});

it("reads a history that several chats share once, and shows its hit on the most recent chat", async () => {
  // A bot's chats replay one log; a hit in it would otherwise show once per chat.
  const shared = [{ role: "assistant" as const, text: "the marmalade sandwich" }];
  const chats = [
    chat("older", { lastActivityAt: "2026-10-01T00:00:00Z", messages: shared, historyKey: "kit" }),
    chat("newer", { lastActivityAt: "2026-12-01T00:00:00Z", messages: shared, historyKey: "kit" }),
    chat("other-bot", {
      lastActivityAt: "2026-11-01T00:00:00Z",
      messages: shared,
      historyKey: "other",
    }),
  ];
  const { readMessages, reads } = reader(chats);
  const result = await searchChats({
    candidates: chats,
    query: "marmalade",
    nameLabel: "bot",
    includeArchived: true,
    readMessages,
  });
  expect(result.hits.map((hit) => hit.agentId)).toEqual(["newer", "other-bot"]);
  expect(reads).toEqual(["newer", "other-bot"]);
});

it("finds a phrase that Markdown syntax splits in the raw text", async () => {
  const chats = [
    chat("split", {
      messages: [
        { role: "assistant", text: "a **lean** codebase" },
        { role: "assistant", text: "lean on `the` codebase" },
      ],
    }),
  ];
  const { readMessages } = reader(chats);
  const result = await searchChats({
    candidates: chats,
    query: "lean codebase",
    nameLabel: "bot",
    includeArchived: true,
    readMessages,
  });
  expect(result.hits.map((hit) => hit.snippet)).toEqual(["a lean codebase"]);
});

it("finds a word that Markdown syntax splits inside it", async () => {
  // "zebra" is not in the raw text, but the reader sees it: a raw-text filter must not skip these.
  const chats = [
    chat("inside", {
      messages: [{ role: "assistant", text: "the **zeb**ra crossing" }],
    }),
  ];
  const { readMessages } = reader(chats);
  const result = await searchChats({
    candidates: chats,
    query: "zebra crossing",
    nameLabel: "bot",
    includeArchived: true,
    readMessages,
  });
  expect(result.hits.map((hit) => hit.snippet)).toEqual(["the zebra crossing"]);
});

it("keys a shared history by its session, whichever provider replays it", () => {
  // A bot's Claude Code and Antigravity chats both replay the bot's one OptChat log.
  const session = 'plugin:{"version":1,"data":{"bot":"kit"}}';
  expect(chatHistoryKey({ provider: "optchat-cc", sessionId: session })).toBe(
    chatHistoryKey({ provider: "optchat-agy", sessionId: session }),
  );
  expect(chatHistoryKey({ provider: "pi", sessionId: "/sessions/a.jsonl" })).not.toBe(
    chatHistoryKey({ provider: "pi", sessionId: "/sessions/b.jsonl" }),
  );
  expect(chatHistoryKey(null)).toBeNull();
});

it("keys a pi chat by its session file, where its history is read from", () => {
  // Two pi chats can report the same session id while each reads its own session file: the
  // shared id must not make the second chat's history unsearchable.
  expect(
    chatHistoryKey({ provider: "pi", sessionId: "s", nativeHandle: "/sessions/a.jsonl" }),
  ).not.toBe(chatHistoryKey({ provider: "pi", sessionId: "s", nativeHandle: "/sessions/b.jsonl" }));
  // A chat moved to another engine that resumes the same file still shows one history.
  expect(
    chatHistoryKey({ provider: "pi", sessionId: "s", nativeHandle: "/sessions/a.jsonl" }),
  ).toBe(
    chatHistoryKey({ provider: "optchat", sessionId: "s2", nativeHandle: "/sessions/a.jsonl" }),
  );
});

it("keys a bot's pi chat by the bot's log, as its chats on other engines", () => {
  const persistence = { version: 1, data: { bot: "kit" } };
  expect(
    chatHistoryKey({
      provider: "optchat",
      sessionId: "s",
      nativeHandle: "/sessions/a.jsonl",
      metadata: { pluginProviderPersistence: persistence },
    }),
  ).toBe(
    chatHistoryKey({ provider: "optchat-cc", sessionId: `plugin:${JSON.stringify(persistence)}` }),
  );
});
