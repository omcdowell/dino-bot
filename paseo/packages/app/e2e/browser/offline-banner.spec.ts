import { expect, test } from "../support/fixtures";
import { installDaemonWebSocketGate } from "../support/helpers/daemon-websocket-gate";
import { seedMockAgentWorkspace } from "../support/helpers/mock-agent";
import { getServerId } from "../support/helpers/server-id";
import {
  buildHostAgentDetailRoute,
  buildSettingsHostSectionRoute,
} from "../../src/utils/host-routes";

// OB1: a host outage is one indicator in the agent panel, the connection banner, in plain words on
// one line (a long host name ends in an ellipsis), and the "Reconnecting to host" toast is not
// drawn with it. Before, the banner showed the OS error ("Offline: ... Socket is not connected"),
// wrapped to two lines, under the toast.

const LONG_HOST_NAME = "Build host with a rather long name for the offline banner check";
const RAW_ERROR = /Offline:|couldn.t be completed|Socket is not connected|ECONNREFUSED/;

test("a host outage shows one banner in plain words on one line, without the toast", async ({
  page,
}, testInfo) => {
  test.setTimeout(120_000);
  await page.setViewportSize({ width: 390, height: 844 });
  const serverId = getServerId();
  const agent = await seedMockAgentWorkspace({
    repoPrefix: "offline-banner-",
    title: "Offline banner",
    initialPrompt: "Write a short note about the offline banner",
  });
  const gate = await installDaemonWebSocketGate(page);
  try {
    // The host's name on this device: a long one, longer than the banner's line.
    await page.goto(buildSettingsHostSectionRoute(serverId, "host"));
    await page.getByTestId("host-page-label-edit-button").click();
    await page.getByTestId("host-page-rename-modal-input").fill(LONG_HOST_NAME);
    await page.getByTestId("host-page-rename-modal-submit").click();
    await expect(page.getByTestId("host-page-rename-modal-input")).toHaveCount(0);
    // Keep the renamed host over the next navigation (the fixture reseeds the host list on each).
    await page.evaluate(() => {
      const nonce = localStorage.getItem("@paseo:e2e-seed-nonce");
      if (nonce) localStorage.setItem("@paseo:e2e-disable-default-seed-once", nonce);
    });

    await page.goto(buildHostAgentDetailRoute(serverId, agent.agentId, agent.workspaceId));
    await expect(page.getByText("Write a short note about the offline banner").first()).toBeVisible(
      { timeout: 30_000 },
    );
    await gate.drop();
    await gate.waitForBlockedConnection();

    const banner = page.getByTestId("connection-banner");
    await expect(banner).toBeVisible({ timeout: 20_000 });
    await page.screenshot({ path: testInfo.outputPath("offline-banner.png") });
    if (process.env.OFFLINE_BANNER_SHOTS) {
      await page.screenshot({ path: `${process.env.OFFLINE_BANNER_SHOTS}/browser-offline.png` });
    }
    await expect(page.getByTestId("agent-reconnecting-toast")).toHaveCount(0);
    const line = page.getByTestId("connection-banner-text-one-line");
    await expect(line).toHaveText(`Reconnecting to ${LONG_HOST_NAME}…`);
    expect(await banner.textContent()).not.toMatch(RAW_ERROR);
    // One line: the text is no taller than its line height, cut with an ellipsis.
    const { height, lineHeight } = await line.evaluate((el) => ({
      height: el.getBoundingClientRect().height,
      lineHeight: parseFloat(getComputedStyle(el).lineHeight) || 20,
    }));
    expect(height).toBeLessThanOrEqual(lineHeight + 1);
  } finally {
    gate.restore();
    await agent.cleanup();
  }
});
