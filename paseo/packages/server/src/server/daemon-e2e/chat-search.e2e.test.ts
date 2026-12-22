import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, test } from "vitest";
import type { AgentClient, AgentPersistenceHandle } from "../agent/agent-sdk-types.js";
import { readPiStoredMessages } from "../agent/providers/pi/stored-messages.js";
import { createTestAgentClient, createTestAgentClients } from "../test-utils/fake-agent-client.js";
import { createDaemonTestContext, type DaemonTestContext } from "../test-utils/index.js";

// The Command Center's Chats section: one daemon search over bot chats by name, title and message
// text. An archived chat is not loaded; its text comes from its provider's session file.

const ARCHIVED_AT = "2026-11-20T10:00:00.000Z";

let ctx: DaemonTestContext;
let root: string;

/** A pi stand-in that does not start pi: it reads stored sessions with the real reader. */
function piReadingClient(): AgentClient {
  return Object.assign(createTestAgentClient("pi"), {
    readStoredMessages: async (handle: AgentPersistenceHandle) =>
      typeof handle.nativeHandle === "string"
        ? await readPiStoredMessages(handle.nativeHandle)
        : null,
  });
}

function piSession(file: string, texts: Array<["user" | "assistant", string]>): void {
  const lines = [{ type: "session", version: 3, id: "s", timestamp: ARCHIVED_AT, cwd: root }];
  let parentId: string | null = null;
  texts.forEach(([role, text], index) => {
    const id = `m${index}`;
    lines.push({
      type: "message",
      id,
      parentId,
      timestamp: ARCHIVED_AT,
      message:
        role === "user" ? { role, content: text } : { role, content: [{ type: "text", text }] },
    } as never);
    parentId = id;
  });
  writeFileSync(file, lines.map((line) => `${JSON.stringify(line)}\n`).join(""));
}

function seedArchivedChat(paseoHome: string): void {
  const sessionFile = path.join(root, "archived-session.jsonl");
  piSession(sessionFile, [
    ["user", "what did we decide about the marmalade budget?"],
    ["assistant", "We agreed the **marmalade** budget stays at two jars."],
  ]);
  const agentsDir = path.join(paseoHome, "agents");
  mkdirSync(agentsDir, { recursive: true });
  writeFileSync(
    path.join(agentsDir, "chat-archived.json"),
    JSON.stringify({
      id: "chat-archived",
      provider: "pi",
      cwd: root,
      createdAt: ARCHIVED_AT,
      updatedAt: ARCHIVED_AT,
      lastActivityAt: ARCHIVED_AT,
      title: "Old planning chat",
      labels: { bot: "tweety-bird" },
      lastStatus: "closed",
      config: null,
      persistence: { provider: "pi", sessionId: "s", nativeHandle: sessionFile },
      archivedAt: ARCHIVED_AT,
      workspaceId: "wks_tweety_folder",
    }),
  );
}

async function startDaemon(): Promise<DaemonTestContext> {
  return await createDaemonTestContext({
    paseoHomeRoot: path.join(root, "home"),
    agentClients: { ...createTestAgentClients(), pi: piReadingClient() },
  });
}

beforeEach(async () => {
  root = mkdtempSync(path.join(tmpdir(), "chat-search-e2e-"));
  seedArchivedChat(path.join(root, "home", ".paseo"));
  ctx = await startDaemon();
});

afterEach(async () => {
  await ctx.cleanup();
  rmSync(root, { recursive: true, force: true });
}, 60_000);

test("finds active and archived bot chats by name, title and message, archived last", async () => {
  expect(ctx.client.getLastServerInfoMessage()?.features?.chatSearch).toBe(true);
  const manager = ctx.daemon.daemon.agentManager;
  const live = await ctx.client.createAgent({
    provider: "codex",
    cwd: root,
    title: "Groceries",
    labels: { bot: "kitchen-bot" },
  });
  await manager.appendTimelineItem(live.id, {
    type: "user_message",
    text: "add marmalade to the list",
  });
  const titled = await ctx.client.createAgent({
    provider: "codex",
    cwd: root,
    title: "Marmalade recipes",
    labels: { bot: "kitchen-bot" },
  });
  // Not a bot chat: never in the Chats section.
  await ctx.client.createAgent({ provider: "codex", cwd: root, title: "marmalade script" });

  const all = await ctx.client.searchChats({
    query: "marmalade",
    nameLabel: "bot",
    includeArchived: true,
  });
  expect(all.error).toBeNull();
  expect(all.nextCursor).toBeNull();
  expect(all.hits.map((hit) => [hit.agentId, hit.match, hit.archived, hit.name])).toEqual([
    [titled.id, "title", false, "kitchen-bot"],
    [live.id, "message", false, "kitchen-bot"],
    ["chat-archived", "message", true, "tweety-bird"],
  ]);
  expect(all.hits[1]!.snippet).toBe("add marmalade to the list");
  expect(all.hits[2]!.snippet).toBe("what did we decide about the marmalade budget?");
  // Each hit names the workspace the chat opens in.
  expect(all.hits[1]!.workspaceId).toBe(live.workspaceId);
  expect(all.hits[2]!.workspaceId).toBe("wks_tweety_folder");
  // The archived chat was read from its session file, not loaded.
  expect(manager.getAgent("chat-archived")).toBeNull();

  const activeOnly = await ctx.client.searchChats({
    query: "marmalade",
    nameLabel: "bot",
    includeArchived: false,
  });
  expect(activeOnly.hits.map((hit) => hit.agentId)).toEqual([titled.id, live.id]);

  const byName = await ctx.client.searchChats({
    query: "tweety bird",
    nameLabel: "bot",
    includeArchived: true,
  });
  expect(byName.hits.map((hit) => [hit.agentId, hit.match])).toEqual([["chat-archived", "name"]]);
}, 30_000);

test("finds an archived pi chat whose session id another chat shares, by its own file", async () => {
  // A newer chat whose pi reports the same session id, with a session file of its own. The
  // archived chat's history is its file, so it is still searched.
  // The daemon reads its agent records once, at start, and its cleanup removes its home.
  await ctx.cleanup();
  seedArchivedChat(path.join(root, "home", ".paseo"));
  const sessionFile = path.join(root, "newer-session.jsonl");
  piSession(sessionFile, [["user", "add jam to the list"]]);
  writeFileSync(
    path.join(root, "home", ".paseo", "agents", "chat-newer.json"),
    JSON.stringify({
      id: "chat-newer",
      provider: "pi",
      cwd: root,
      createdAt: "2026-12-01T10:00:00.000Z",
      updatedAt: "2026-12-01T10:00:00.000Z",
      lastActivityAt: "2026-12-01T10:00:00.000Z",
      title: "Groceries",
      labels: { bot: "kitchen-bot" },
      lastStatus: "closed",
      config: null,
      persistence: { provider: "pi", sessionId: "s", nativeHandle: sessionFile },
      workspaceId: "wks_kitchen_folder",
    }),
  );
  ctx = await startDaemon();
  const result = await ctx.client.searchChats({
    query: "marmalade",
    nameLabel: "bot",
    includeArchived: true,
  });
  expect(result.error).toBeNull();
  expect(result.hits.map((hit) => [hit.agentId, hit.match, hit.snippet])).toEqual([
    ["chat-archived", "message", "what did we decide about the marmalade budget?"],
  ]);
}, 30_000);

test("a newer search on the connection cancels the older one", async () => {
  const first = ctx.client.searchChats({
    query: "marmalade",
    nameLabel: "bot",
    includeArchived: true,
  });
  const second = ctx.client.searchChats({ query: "jars", nameLabel: "bot", includeArchived: true });
  const [older, newer] = await Promise.all([first, second]);
  expect(older.cancelled).toBe(true);
  expect(older.hits).toEqual([]);
  expect(newer.hits.map((hit) => [hit.agentId, hit.snippet])).toEqual([
    ["chat-archived", "We agreed the marmalade budget stays at two jars."],
  ]);
}, 30_000);

test("searches one chat's history as rendered, paging past 200 hits", async () => {
  const manager = ctx.daemon.daemon.agentManager;
  const agent = await ctx.client.createAgent({ provider: "codex", cwd: root, title: "Search" });
  const expected: Array<{ role: "user" | "assistant"; count: number }> = [];
  for (let index = 0; index < 600; index += 1) {
    if (index % 10 === 0) {
      await manager.appendTimelineItem(agent.id, {
        type: "user_message",
        text: `is the zebra crossing ${index} near? Zebra crossing!`,
      });
      expected.push({ role: "user", count: 2 });
    }
    const kind = index % 3;
    // Rendered: "The zebra crossing" (a match), a link whose target is not shown, and no match.
    const text = [
      `The **zeb**ra crossing ${index}.`,
      `See [the docs](https://example.com/zebra-crossing) ${index}.`,
      `Nothing about it ${index}.`,
    ][kind]!;
    await manager.appendTimelineItem(agent.id, {
      type: "assistant_message",
      text,
      messageId: `m${index}`,
    });
    if (kind === 0) expected.push({ role: "assistant", count: 1 });
  }
  const found: Array<{ role: string; count: number; seq: number }> = [];
  let cursor: number | undefined;
  let pages = 0;
  for (;;) {
    const page = await ctx.client.searchAgentTimeline({
      agentId: agent.id,
      query: "zebra crossing",
      cursor,
    });
    pages += 1;
    found.push(...page.locations);
    if (page.nextCursor === null) break;
    cursor = page.nextCursor;
  }
  expect(pages).toBe(2);
  expect(found.map(({ role, count }) => ({ role, count }))).toEqual(expected);
  const seqs = found.map((location) => location.seq);
  expect(seqs).toEqual([...seqs].sort((a, b) => a - b));
  expect(new Set(seqs).size).toBe(seqs.length);
}, 60_000);
