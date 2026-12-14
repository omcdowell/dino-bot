import { describe, expect, it } from "vitest";
import type { ChatSearchHit, ChatSearchPayload } from "@getpaseo/client/internal/daemon-client";
import {
  botChatWorkspaceKeys,
  botDisplayName,
  buildChatResults,
  collectChatHits,
  mergeHostChatHits,
  recentBotChatHits,
  type BotChatAgent,
  type HostChatHit,
} from "./chat-search-model";
import { PINNED_SECTION_BAND, projectCommandCenterRows } from "./results";

function hit(agentId: string, options: Partial<ChatSearchHit> = {}): ChatSearchHit {
  return {
    agentId,
    title: options.title ?? null,
    name: options.name ?? "tweety-bird",
    archived: options.archived ?? false,
    lastActivityAt: options.lastActivityAt ?? "2026-12-01T00:00:00.000Z",
    workspaceId: options.workspaceId ?? null,
    match: options.match ?? "message",
    snippet: options.snippet ?? null,
  };
}

function page(hits: ChatSearchHit[], nextCursor: number | null, cancelled?: boolean) {
  return {
    requestId: "r",
    hits,
    nextCursor,
    error: null,
    ...(cancelled ? { cancelled } : {}),
  } satisfies ChatSearchPayload;
}

const labels = {
  archived: "Archived",
  untitled: "New agent",
  timeAgo: () => "2 days ago",
};

describe("Chats section rows", () => {
  it("marks an archived chat and shows the bot and the matching line", () => {
    const hits: HostChatHit[] = [
      {
        ...hit("chat-1", {
          title: "Old planning chat",
          archived: true,
          snippet: "…the marmalade budget stays…",
        }),
        serverId: "srv-1",
        serverLabel: "Laptop",
      },
      {
        ...hit("chat-2", { title: null, name: "the-fat-controller" }),
        serverId: "srv-1",
        serverLabel: "Laptop",
      },
    ];
    const rows = buildChatResults({ hits, showHost: false, labels, open: () => undefined });
    expect(
      rows.map((row) => ({
        id: row.id,
        title: row.title,
        subtitle: row.subtitle,
        archivedLabel: row.archivedLabel,
      })),
    ).toEqual([
      {
        id: "chat:srv-1:chat-1",
        title: "Old planning chat",
        subtitle: "Tweety Bird · …the marmalade budget stays…",
        archivedLabel: "Archived",
      },
      // No title: the bot's name is the title, and no match line means when it was last used.
      {
        id: "chat:srv-1:chat-2",
        title: "The Fat Controller",
        subtitle: "2 days ago",
        archivedLabel: null,
      },
    ]);
  });

  it("names the host when more than one is connected", () => {
    const [row] = buildChatResults({
      hits: [{ ...hit("a", { title: "T" }), serverId: "srv-2", serverLabel: "Studio" }],
      showHost: true,
      labels,
      open: () => undefined,
    });
    expect(row!.subtitle).toBe("Studio · Tweety Bird · 2 days ago");
  });

  it("opens the chat in its workspace on its host when tapped, archived or not", () => {
    const opened: unknown[] = [];
    const rows = buildChatResults({
      hits: [
        {
          ...hit("archived", { archived: true, workspaceId: "tweety-folder" }),
          serverId: "srv-1",
          serverLabel: "L",
        },
        { ...hit("active"), serverId: "srv-2", serverLabel: "S" },
      ],
      showHost: true,
      labels,
      open: (target) => opened.push(target),
    });
    rows[0]!.run();
    rows[1]!.run();
    expect(opened).toEqual([
      { serverId: "srv-1", agentId: "archived", workspaceId: "tweety-folder" },
      { serverId: "srv-2", agentId: "active", workspaceId: null },
    ]);
  });

  it("is a pinned, titled section of tall rows", () => {
    const results = buildChatResults({
      hits: [{ ...hit("a"), serverId: "s", serverLabel: "S" }],
      showHost: false,
      labels,
      open: () => undefined,
    });
    const projection = projectCommandCenterRows([
      { id: "chats", band: PINNED_SECTION_BAND, rank: 1, title: "Chats", results },
    ]);
    expect(projection.rows.map((row) => [row.kind, row.key, row.height])).toEqual([
      ["section", "section:chats", 32],
      ["result", "chat:s:a", 56],
    ]);
    expect(projection.selectableResults.map((result) => result.id)).toEqual(["chat:s:a"]);
  });
});

describe("collectChatHits", () => {
  it("pages until enough hits are in, then ranks active before archived", async () => {
    const cursors: Array<number | undefined> = [];
    const pages = [
      page([hit("old-archived", { archived: true })], 3),
      page([hit("by-title", { match: "title" }), hit("by-body")], 6),
      page([hit("never-fetched")], null),
    ];
    const hits = await collectChatHits({
      wanted: 3,
      isStale: () => false,
      search: async ({ cursor }) => {
        cursors.push(cursor);
        return pages.shift()!;
      },
    });
    expect(cursors).toEqual([undefined, 3]);
    expect(hits?.map((entry) => entry.agentId)).toEqual(["by-title", "by-body", "old-archived"]);
  });

  it("gives up a search the daemon cancelled or the app moved past", async () => {
    expect(
      await collectChatHits({
        isStale: () => false,
        search: async () => page([hit("a")], null, true),
      }),
    ).toBeNull();
    expect(
      await collectChatHits({ isStale: () => true, search: async () => page([hit("a")], null) }),
    ).toBeNull();
  });

  it("resumes at the page a dropped connection lost, keeping the pages before it", async () => {
    const cursors: Array<number | undefined> = [];
    const recovered: unknown[] = [];
    const replies: Array<() => ChatSearchPayload> = [
      () => page([hit("active-log-hit")], 12),
      () => {
        throw new Error("Connection closed");
      },
      () => page([hit("archived-log-hit", { archived: true })], null),
    ];
    const hits = await collectChatHits({
      isStale: () => false,
      search: async ({ cursor }) => {
        cursors.push(cursor);
        return replies.shift()!();
      },
      recover: async (error) => {
        recovered.push(error);
        return true;
      },
    });
    expect(cursors).toEqual([undefined, 12, 12]);
    expect(recovered).toHaveLength(1);
    expect(hits?.map((entry) => entry.agentId)).toEqual(["active-log-hit", "archived-log-hit"]);
  });

  it("fails instead of answering no hits when the host does not come back", async () => {
    let attempts = 0;
    await expect(
      collectChatHits({
        isStale: () => false,
        search: async () => {
          attempts += 1;
          throw new Error("Connection closed");
        },
        recover: async () => attempts < 3,
      }),
    ).rejects.toThrow("Connection closed");
    expect(attempts).toBe(3);
  });

  it("drops a failed search the app has moved past", async () => {
    let stale = false;
    expect(
      await collectChatHits({
        isStale: () => stale,
        search: async () => {
          stale = true;
          throw new Error("Connection closed");
        },
        recover: async () => true,
      }),
    ).toBeNull();
  });
});

it("merges hosts in one ranking", () => {
  const merged = mergeHostChatHits([
    { serverId: "a", serverLabel: "A", hits: [hit("a-archived", { archived: true })] },
    {
      serverId: "b",
      serverLabel: "B",
      hits: [hit("b-new", { lastActivityAt: "2026-12-02T00:00:00.000Z" })],
    },
  ]);
  expect(merged.map((entry) => [entry.serverId, entry.agentId])).toEqual([
    ["b", "b-new"],
    ["a", "a-archived"],
  ]);
});

describe("bot chats outside the Chats section", () => {
  function agent(id: string, options: Partial<BotChatAgent> = {}): BotChatAgent {
    return {
      serverId: options.serverId ?? "srv",
      serverLabel: "Laptop",
      id,
      title: options.title ?? null,
      labels: options.labels ?? { bot: "tweety-bird" },
      lastActivityAt: options.lastActivityAt ?? new Date("2026-12-01T00:00:00.000Z"),
      workspaceId: options.workspaceId ?? null,
    };
  }
  const everyHost = () => true;

  it("drops a workspace row only when it holds nothing but bot chats", () => {
    const agents = [
      agent("bot-1", { workspaceId: "tweety-folder" }),
      agent("bot-2", { workspaceId: "mixed" }),
      agent("coder", { workspaceId: "mixed", labels: {} }),
      agent("coder-2", { workspaceId: "repo", labels: {} }),
    ];
    expect([...botChatWorkspaceKeys(agents, everyHost)]).toEqual(["srv:tweety-folder"]);
  });

  it("keeps everything on a host without chat search", () => {
    const agents = [agent("bot-1", { workspaceId: "tweety-folder" })];
    expect([...botChatWorkspaceKeys(agents, () => false)]).toEqual([]);
    expect(recentBotChatHits(agents, () => false, 5)).toEqual([]);
  });

  it("lists the newest bot chats under Chats before anything is typed", () => {
    const hits = recentBotChatHits(
      [
        agent("older", { lastActivityAt: new Date("2026-11-01T00:00:00.000Z") }),
        agent("coder", { labels: {} }),
        agent("newer", {
          title: "Today",
          workspaceId: "tweety-folder",
          lastActivityAt: new Date("2026-12-02T00:00:00.000Z"),
        }),
      ],
      everyHost,
      5,
    );
    expect(
      hits.map((entry) => [
        entry.agentId,
        entry.title,
        entry.name,
        entry.archived,
        entry.workspaceId,
      ]),
    ).toEqual([
      ["newer", "Today", "tweety-bird", false, "tweety-folder"],
      ["older", null, "tweety-bird", false, null],
    ]);
  });
});

it("spells a bot id the way the bot is named", () => {
  expect(botDisplayName("the-fat-controller")).toBe("The Fat Controller");
  expect(botDisplayName("yoda")).toBe("Yoda");
});
