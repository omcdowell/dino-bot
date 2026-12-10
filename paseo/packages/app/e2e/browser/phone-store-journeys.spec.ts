import { expect, test } from "../support/fixtures";
import { awaitAssistantMessage, expectAgentIdle } from "../support/helpers/agent-stream";
import { expectComposerVisible, submitMessage } from "../support/helpers/composer";
import { installDaemonWebSocketGate } from "../support/helpers/daemon-websocket-gate";
import { openAgentRoute, seedMockAgentWorkspace } from "../support/helpers/mock-agent";
import { waitForPermissionPrompt } from "../support/helpers/permissions";
import {
  expectTimelinePromptVisible,
  holdNextOlderTimelinePage,
  scrollTimelineUntilOlderHistoryIsReachable,
  scrollTimelineToOldestLoadedEdge,
  seedLongMockAgentTimeline,
} from "../support/helpers/timeline-pagination";

/**
 * R10 (one phone store): the AR1 journeys J2–J5 and an offline cold start, in the web build. The
 * app keeps heads, chat logs, sync cursors, the outbox and drafts in one store (IndexedDB here,
 * phone.sqlite on the phone) and resumes with sync_cursors.
 */

type DaemonWebSocketGate = Awaited<ReturnType<typeof installDaemonWebSocketGate>>;
type Page = import("@playwright/test").Page;

interface HelloRequest {
  type: "hello";
  capabilities?: Record<string, unknown>;
  rs?: Record<string, { e: string; s: number } | null>;
}

function hellos(gate: DaemonWebSocketGate): HelloRequest[] {
  return gate.getClientRequests("hello") as unknown as HelloRequest[];
}

function chat(page: Page) {
  return page.locator('[data-testid="agent-chat-scroll"]:visible').first();
}

function readLegacyOutbox(page: Page): Promise<string> {
  return page.evaluate(() => window.localStorage.getItem("paseo-outbox") ?? "");
}

async function expectSentOnce(page: Page, prompt: string) {
  await expect(chat(page).getByTestId("user-message").filter({ hasText: prompt })).toHaveCount(1, {
    timeout: 30_000,
  });
}

test.describe("Phone store journeys (R10)", () => {
  test("J2 send → first token and done; an offline cold start shows heads and the last chat", async ({
    page,
  }) => {
    test.setTimeout(180_000);
    const gate = await installDaemonWebSocketGate(page);
    const agent = await seedMockAgentWorkspace({
      repoPrefix: "phone-store-j2-",
      title: "Phone store cold start",
    });
    try {
      await openAgentRoute(page, agent);
      await expectComposerVisible(page);
      // sync_cursors is negotiated: the hello asks for it and the daemon answers with heads.
      await gate.waitForServerMessage("sync.heads");
      expect(hellos(gate).at(-1)?.capabilities).toMatchObject({ sync_cursors: true });

      const prompt = "R10 journey two: say something short.";
      await submitMessage(page, prompt);
      await awaitAssistantMessage(page);
      await expectAgentIdle(page);
      await expectSentOnce(page, prompt);
      const hellosBefore = hellos(gate).length;

      // The daemon goes away; the app starts cold with no connection at all.
      await gate.drop();
      await page.reload({ waitUntil: "commit" });
      await gate.waitForBlockedConnection();
      // Heads: the agent's title (its tab label, from the stored head; this e2e host lists no
      // project rows in the sidebar). The last chat: the prompt sent above.
      await expect(page.getByText("Phone store cold start").first()).toBeVisible({
        timeout: 60_000,
      });
      await expectTimelinePromptVisible(page, prompt);

      // Back online: the first hello of the new run carries the heads cursor stored before the
      // cold start, read from the phone store.
      gate.restore();
      await expect
        .poll(() => hellos(gate).length, { timeout: 60_000 })
        .toBeGreaterThan(hellosBefore);
      const resumed = hellos(gate)[hellosBefore];
      expect(resumed?.rs?.heads).toEqual(expect.objectContaining({ e: expect.any(String) }));
      await expectSentOnce(page, prompt);
    } finally {
      gate.restore();
      await agent.cleanup();
    }
  });

  test("J3 a 10 s blackout resumes with no gaps or duplicates", async ({ page }) => {
    test.setTimeout(180_000);
    const gate = await installDaemonWebSocketGate(page);
    const agent = await seedLongMockAgentTimeline({ turns: 3, liveTurns: "ten-second-stream" });
    try {
      await openAgentRoute(page, agent);
      await expectTimelinePromptVisible(page, agent.newestPrompt);

      await gate.drop();
      // The blackout lasts one ten-second turn that runs entirely while the app is cut off.
      const missed = "R10 journey three: written during the blackout.";
      await agent.client.sendAgentMessage(agent.agentId, missed);
      await agent.client.waitForFinish(agent.agentId, 60_000);
      gate.restore();

      await expectTimelinePromptVisible(page, missed);
      await expectSentOnce(page, missed);
      for (const prompt of agent.prompts) await expectSentOnce(page, prompt);
      // The resume named this chat's cursor in the hello.
      expect(hellos(gate).at(-1)?.rs?.[`chat:${agent.agentId}`]).toBeTruthy();
    } finally {
      gate.restore();
      await agent.cleanup();
    }
  });

  test("J4 a message composed offline drains from the outbox once", async ({ page }) => {
    test.setTimeout(180_000);
    const gate = await installDaemonWebSocketGate(page);
    const agent = await seedMockAgentWorkspace({
      repoPrefix: "phone-store-j4-",
      title: "Phone store outbox",
    });
    try {
      await openAgentRoute(page, agent);
      await expectComposerVisible(page);
      await gate.waitForServerMessage("sync.heads");
      const sendsBefore = gate.getClientRequestCount("send_agent_message_request");

      await gate.drop();
      await gate.waitForBlockedConnection();
      const offline = "R10 journey four: composed with no connection.";
      await submitMessage(page, offline);
      // Queued on the device, not lost: it shows in the chat while offline.
      await expect(chat(page).getByText(offline).first()).toBeVisible({ timeout: 30_000 });

      gate.restore();
      await awaitAssistantMessage(page);
      await expectAgentIdle(page);
      await expectSentOnce(page, offline);
      const sends = gate
        .getClientRequests("send_agent_message_request")
        .slice(sendsBefore)
        .filter((request) => JSON.stringify(request).includes(offline));
      expect(sends).toHaveLength(1);
    } finally {
      gate.restore();
      await agent.cleanup();
    }
  });

  test("J5 a permission prompt arrives while a long history loads", async ({ page }) => {
    test.setTimeout(240_000);
    // Longer than one sync chat answer (a tail of 40 entries), so older pages are left to load.
    const agent = await seedLongMockAgentTimeline({ turns: 60 });
    try {
      // The next older history page is held back (the route catches sockets opened after it).
      const older = await holdNextOlderTimelinePage(page, agent);
      await openAgentRoute(page, agent);
      await expectTimelinePromptVisible(page, agent.newestPrompt);
      await scrollTimelineToOldestLoadedEdge(page);
      await older.expectLoading();

      await agent.client.sendAgentMessage(agent.agentId, "Emit synthetic plan approval.");
      // P0: the prompt shows while the history page is still in flight.
      await waitForPermissionPrompt(page, 60_000);

      older.release();
      await scrollTimelineUntilOlderHistoryIsReachable(page, agent.oldestPrompt);
      await expect(page.getByTestId("permission-request-question").first()).toBeVisible();
    } finally {
      await agent.cleanup();
    }
  });

  test("rollback: the paseo-phone-store switch runs the outbox journey on the old stores", async ({
    page,
  }) => {
    test.setTimeout(180_000);
    // AsyncStorage is localStorage on the web build; the switch is read at start.
    await page.addInitScript(() => window.localStorage.setItem("paseo-phone-store", "off"));
    const gate = await installDaemonWebSocketGate(page);
    const agent = await seedMockAgentWorkspace({
      repoPrefix: "phone-store-rollback-",
      title: "Phone store rollback",
    });
    try {
      await openAgentRoute(page, agent);
      await expectComposerVisible(page);
      await expect.poll(() => hellos(gate).length, { timeout: 60_000 }).toBeGreaterThan(0);
      // Off: no sync_cursors, so the daemon serves the old fetch paths.
      expect(hellos(gate).at(-1)?.capabilities?.sync_cursors).toBeUndefined();
      expect(hellos(gate).at(-1)?.rs).toBeUndefined();

      await gate.drop();
      await gate.waitForBlockedConnection();
      const offline = "R10 rollback: composed with no connection.";
      await submitMessage(page, offline);
      // The outbox is back in AsyncStorage.
      await expect.poll(() => readLegacyOutbox(page)).toContain(offline);

      gate.restore();
      await awaitAssistantMessage(page);
      await expectAgentIdle(page);
      await expectSentOnce(page, offline);
    } finally {
      gate.restore();
      await agent.cleanup();
    }
  });
});
