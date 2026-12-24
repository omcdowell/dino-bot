import { randomUUID } from "node:crypto";
import { submitMessage, expectComposerEditable } from "../support/helpers/composer";
import { metroTest as test, expect } from "../support/fixtures";
import { buildCreateAgentPreferences, buildSeededHost } from "../support/helpers/daemon-registry";
import {
  startIsolatedHostDaemon,
  type IsolatedHostDaemon,
} from "../support/helpers/isolated-host-daemon";
import type { MockAgentWorkspace } from "../support/helpers/mock-agent";
import { seedWorkspace } from "../support/helpers/seed-client";
import {
  expectTimelinePromptVisible,
  holdOlderHistoryPages,
  openAgentTimeline,
  scrollThroughOlderHistoryPages,
} from "../support/helpers/timeline-pagination";

const serverId = `srv_old_pagination_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
let daemon: IsolatedHostDaemon | undefined;
let agent: MockAgentWorkspace | undefined;

// Installing and starting the published daemon depends on the network and on how busy the machine
// is, so it has its own limit and cannot use up the time of the checks.
test.beforeAll(async () => {
  test.setTimeout(120_000);
  daemon = await startIsolatedHostDaemon(serverId, { publishedVersion: "0.2.5" });
  const workspace = await seedWorkspace({
    repoPrefix: "timeline-old-daemon-pagination-",
    port: daemon.port,
  });
  agent = {
    agentId: "",
    workspaceId: workspace.workspaceId,
    cwd: workspace.repoPath,
    client: workspace.client,
    cleanup: workspace.cleanup,
  };
  const createdAgent = await workspace.client.createAgent({
    provider: "mock",
    cwd: workspace.repoPath,
    workspaceId: workspace.workspaceId,
    title: "Published daemon pagination regression",
    modeId: "load-test",
    model: "ten-second-stream",
  });
  agent.agentId = createdAgent.id;

  for (let index = 0; index < 40; index += 1) {
    await agent.client.sendAgentMessage(
      agent.agentId,
      `timeline-pagination-older-turn-${index}: emit 1 coalesced agent stream updates`,
    );
    await agent.client.waitForFinish(agent.agentId, 15_000);
  }
  await agent.client.sendAgentMessage(agent.agentId, "build a realistic long mock timeline");
  await agent.client.waitForFinish(agent.agentId, 20_000);
  for (let index = 0; index < 20; index += 1) {
    await agent.client.sendAgentMessage(
      agent.agentId,
      `timeline-pagination-turn-${index}: emit 1 coalesced agent stream updates`,
    );
    await agent.client.waitForFinish(agent.agentId, 15_000);
  }
});

// Runs after a failure or a timeout too, so the daemon and its install never stay behind.
test.afterAll(async () => {
  try {
    await agent?.cleanup();
  } finally {
    await daemon?.close();
  }
});

test("does not repeat an assistant block when the current app paginates a published 0.2.5 daemon", async ({
  page,
}) => {
  test.setTimeout(120_000);
  if (!daemon || !agent) throw new Error("The published daemon was not set up");
  const oldDaemon = daemon;
  const { client, agentId } = agent;
  const observationSockets = new Set<unknown>();
  page.on("websocket", (socket) => {
    socket.on("framesent", ({ payload }) => {
      if (typeof payload !== "string") return;
      const frame = JSON.parse(payload);
      if (
        frame.type === "session" &&
        frame.message.type === "fetch_agents_request" &&
        frame.message.subscribe
      )
        observationSockets.add(socket);
    });
  });

  const host = buildSeededHost({
    serverId,
    endpoint: `127.0.0.1:${oldDaemon.port}`,
    nowIso: new Date().toISOString(),
  });
  await page.addInitScript(
    ({ seededHost, preferences }) => {
      localStorage.setItem("@paseo:e2e", "1");
      localStorage.setItem("@paseo:daemon-registry", JSON.stringify([seededHost]));
      localStorage.setItem("@paseo:create-agent-preferences", JSON.stringify(preferences));
    },
    { seededHost: host, preferences: buildCreateAgentPreferences() },
  );

  const history = await holdOlderHistoryPages(page, agent, oldDaemon.port);
  await openAgentTimeline(page, agent, serverId);
  await expectTimelinePromptVisible(
    page,
    "timeline-pagination-turn-19: emit 1 coalesced agent stream updates",
  );
  await scrollThroughOlderHistoryPages(page, 3, history);

  history.expectRepeatedEntries();
  await history.expectOwnedTextRendered("Now I have a clearer picture.");
  expect(observationSockets.size).toBe(1);

  await test.step("send a live turn after reconnecting the old daemon", async () => {
    // Resolves only once the restarted daemon accepts connections, so the wait below times just the app.
    await oldDaemon.restart();
    await expect.poll(() => observationSockets.size, { timeout: 30_000 }).toBe(2);
    await expectComposerEditable(page);
    await submitMessage(
      page,
      "compatibility-after-reconnect: emit 1 coalesced agent stream updates",
    );
    await expectTimelinePromptVisible(
      page,
      "compatibility-after-reconnect: emit 1 coalesced agent stream updates",
    );
    // The browser and the seed client reconnect independently after the restart.
    await client.connect();
    await client.waitForFinish(agentId, 20_000);
    await page.screenshot({ path: test.info().outputPath("old-daemon-live-reconnect.png") });
  });
  // The terminal step went with terminals in 1bbbca1a74.
});
