import type { Page } from "@playwright/test";
import { buildHostAgentDetailRoute } from "../../src/utils/host-routes";
import { expect, test } from "../support/fixtures";
import {
  startIsolatedHostDaemon,
  type IsolatedHostDaemon,
} from "../support/helpers/isolated-host-daemon";
import { seedMockAgentWorkspace, type MockAgentWorkspace } from "../support/helpers/mock-agent";
import { connectPlainJson } from "../support/helpers/plain-json-socket";

// A new device pairs by typing the server's address, the server restarts while the app stays open,
// and another client creates a chat. On a phone with no list on screen the sync heads are the only
// news of that chat: without them its link stays on "Loading workspace". The web app always asks
// for the directory too (the favicon), which hides the spinner here, so the heads are checked on
// the wire as well as the chat on screen.

test.describe.configure({ timeout: 120_000 });
test.use({ viewport: { width: 390, height: 844 } });

let host: IsolatedHostDaemon | null = null;
const chats: MockAgentWorkspace[] = [];

test.afterEach(async () => {
  for (const chat of chats.splice(0)) await chat.cleanup();
  await host?.close();
  host = null;
});

for (const { name, serverId, existingChat } of [
  { name: "an empty server", serverId: "srv_paired_empty", existingChat: false },
  { name: "a server with a chat", serverId: "srv_paired_existing", existingChat: true },
]) {
  test(`a chat created after a restart reaches a host paired by address: ${name}`, async ({
    page,
  }) => {
    host = await startIsolatedHostDaemon(serverId);
    if (existingChat) await createChat(host, "Older chat");
    const wire = await watchHeads(page, host.port);

    await pairByAddress(page, host.port);
    await expect.poll(() => wire.hellos).toBe(1);

    await host.restart();
    await expect.poll(() => wire.hellos, { timeout: 60_000 }).toBeGreaterThan(1);

    const chat = await createChat(host, "New chat");
    await expect.poll(() => wire.agentIds.has(chat.agentId), { timeout: 15_000 }).toBe(true);

    await openLinkInApp(page, buildHostAgentDetailRoute(serverId, chat.agentId, chat.workspaceId));
    await expect(
      page.getByTestId("message-input-root").filter({ visible: true }).first(),
    ).toBeVisible({ timeout: 30_000 });
  });
}

async function createChat(on: IsolatedHostDaemon, title: string): Promise<MockAgentWorkspace> {
  const chat = await seedMockAgentWorkspace({ repoPrefix: "paired-host-", title, port: on.port });
  chats.push(chat);
  return chat;
}

/** Counts the app's hellos to this daemon and collects the chats its sync heads name. */
async function watchHeads(page: Page, port: number) {
  const seen = { hellos: 0, agentIds: new Set<string>() };
  await page.routeWebSocket(new RegExp(`:${port}/ws`), (ws) => {
    const server = connectPlainJson(ws);
    ws.onMessage((message) => {
      if (parse(message)?.type === "hello") seen.hellos += 1;
      server.send(message);
    });
    server.onMessage((message) => {
      const inner = parse(message)?.message;
      if (inner?.type === "sync.heads") {
        for (const head of inner.payload?.heads ?? []) seen.agentIds.add(head.id);
      }
      ws.send(message);
    });
  });
  return seen;
}

interface Frame {
  type?: string;
  message?: { type?: string; payload?: { heads?: Array<{ id: string }> } };
}

function parse(message: string | Buffer): Frame | null {
  try {
    return JSON.parse(String(message)) as Frame;
  } catch {
    return null;
  }
}

async function pairByAddress(page: Page, port: number): Promise<void> {
  // Runs after the fixture's own script: a new device knows no host.
  await page.addInitScript(() => localStorage.setItem("@paseo:daemon-registry", "[]"));
  await page.goto("/");
  await page.getByTestId("welcome-direct-connection").click();
  await page.getByTestId("direct-host-input").fill("127.0.0.1");
  await page.getByTestId("direct-port-input").fill(String(port));
  await page.getByTestId("direct-host-submit").click();
  await expect(page.getByTestId("welcome-screen")).toHaveCount(0, { timeout: 30_000 });
}

/** Opens a link the way a phone does: inside the running app, with no page load. */
async function openLinkInApp(page: Page, url: string): Promise<void> {
  await page.evaluate((target) => {
    history.pushState(null, "", target);
    window.dispatchEvent(new PopStateEvent("popstate", { state: null }));
  }, url);
}
