import type { Page } from "@playwright/test";
import { expect, test } from "../support/fixtures";
import { gotoAppShell, openSettings } from "../support/helpers/app";
import {
  addConnectedHostAndReload,
  preserveHostRegistryOnNextLoad,
} from "../support/helpers/hosts";
import { openHostSection, selectSettingsHost } from "../support/helpers/settings";
import { getServerId } from "../support/helpers/server-id";
import {
  startRestartableHostDaemon,
  type RestartableHostDaemon,
} from "../support/helpers/versioned-host-daemon";

const PREVIOUS_VERSION = "0.8.0";
const UPDATED_VERSION = "0.9.1";
const HOST_LABEL = "Version restart QA";
const NO_RELOAD_MARKER = "before-restart";
// Since ca655bdc93 the app shows a DinoBot host's display version (server_info productName +
// displayVersion) instead of its engine version, so the label stays the same across an engine
// upgrade. The engine versions above still decide which daemon build runs.
const HOST_VERSION_LABEL = /^DinoBot \d+\.\d+\.\d+/;

interface ReloadMarkerWindow {
  __paseoE2eHostVersionMarker?: string;
}

test.describe.configure({ timeout: 120_000 });

let hostDaemon: RestartableHostDaemon | null = null;

test.afterEach(async () => {
  await hostDaemon?.dispose();
  hostDaemon = null;
});

test("host page shows the restarted daemon's version without reloading", async ({ page }) => {
  const host = await startRestartableHostDaemon(PREVIOUS_VERSION);
  hostDaemon = host;
  const otherHostVersion =
    await test.step("the connected host reports its current daemon version", async () => {
      await gotoAppShell(page);
      await addConnectedHostAndReload(page, {
        serverId: host.serverId,
        label: HOST_LABEL,
        port: host.port,
      });
      const version = await readHelpHostVersion(page, getServerId());
      await readHelpHostVersion(page, host.serverId);
      await openHostPage(page, host);
      await expect(hostIdentity(page)).toContainText("Online");
      await expect(hostVersionBadge(page)).toBeVisible();
      await markPageForNoReloadCheck(page, NO_RELOAD_MARKER);
      return version;
    });

  await test.step("the last known version remains on the host page when the host stops", async () => {
    await host.stop();
    await expect(hostIdentity(page)).toContainText("Error");
    await expect(hostVersionBadge(page)).toBeVisible();
  });

  await test.step("the host daemon restarts on the new version", async () => {
    await host.restartWithVersion(UPDATED_VERSION);
  });

  await test.step("the host page follows the restarted daemon", async () => {
    await expect(hostIdentity(page)).toContainText("Online", { timeout: 30_000 });
    await expect(hostVersionBadge(page)).toBeVisible();
    await expectNoReloadSinceMarker(page);
    // Settings' Back now lands on the host index (Settings > Plugins when no workspace is open,
    // resolveHostIndexRoute), which has no Help button; read the help rows from the app shell,
    // keeping the added host through that load.
    await preserveHostRegistryOnNextLoad(page);
    await gotoAppShell(page);
    await readHelpHostVersion(page, host.serverId);
    expect(await readHelpHostVersion(page, getServerId())).toBe(otherHostVersion);
  });
});

/**
 * The version in the Help menu's row for a host. The row says "Offline" until the host has connected
 * and told its version. The menu is mounted twice, first off screen to be measured and then in its
 * place, hidden until its entrance starts: innerText is empty there, textContent is not.
 */
async function readHelpHostVersion(page: Page, serverId: string): Promise<string> {
  await page.getByTestId("sidebar-help").click();
  const version = page
    .getByTestId(`sidebar-help-host-version-${serverId}`)
    .getByText(HOST_VERSION_LABEL);
  await expect(version).toBeVisible();
  const text = await version.textContent();
  await page.keyboard.press("Escape");
  return text!;
}

async function openHostPage(page: Page, host: RestartableHostDaemon): Promise<void> {
  await openSettings(page);
  await selectSettingsHost(page, host.serverId);
  await openHostSection(page, host.serverId, "host");
}

function hostIdentity(page: Page) {
  return page.getByTestId("host-page-identity");
}

function hostVersionBadge(page: Page) {
  return hostIdentity(page).getByText(HOST_VERSION_LABEL);
}

async function markPageForNoReloadCheck(page: Page, marker: string): Promise<void> {
  // The marker has to cross into the page as an argument: the callback runs in the browser, so a
  // captured Node-side constant is not defined there.
  await page.evaluate((value) => {
    (window as typeof window & ReloadMarkerWindow).__paseoE2eHostVersionMarker = value;
  }, marker);
}

async function expectNoReloadSinceMarker(page: Page): Promise<void> {
  const marker = await page.evaluate(
    () => (window as typeof window & ReloadMarkerWindow).__paseoE2eHostVersionMarker ?? null,
  );
  expect(marker).toBe(NO_RELOAD_MARKER);
}
