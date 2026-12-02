import { expect, type Page } from "@playwright/test";
import { buildSchedulesRoute } from "@/utils/host-routes";

/**
 * Open the app chrome (sidebar, command center) without a workspace.
 *
 * `/` restores the last workspace or, on a host with neither a workspace to restore nor a Bots
 * home (every e2e daemon), lands on Settings › Host › Plugins, which has no sidebar
 * (`resolveHostIndexRoute`). Schedules is the kept top-level page that renders the chrome on its
 * own (`AppWithSidebar`), so specs that need the shell start there. Specs about a workspace go to
 * it by route (`gotoWorkspace`).
 */
export const gotoAppShell = async (page: Page) => {
  await page.goto(buildSchedulesRoute());
  await expect(page.getByTestId("sidebar-settings")).toBeAttached({ timeout: 30_000 });
};

/** Open Settings › General through the sidebar's Settings button (start from `gotoAppShell`). */
export const openSettings = async (page: Page) => {
  const settingsButton = page.locator('[data-testid="sidebar-settings"]:visible').first();
  await expect(settingsButton).toBeVisible();
  await settingsButton.click();
  await expect(page).toHaveURL(/\/settings\/general$/);
};
