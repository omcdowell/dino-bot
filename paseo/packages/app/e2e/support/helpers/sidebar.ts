import { expect, type Page } from "@playwright/test";

// The fork's sidebar is navigation only (Search, Schedules, plugin items, the footer icons).
// Its project and workspace list, hover cards, context menus and display preferences were
// deleted in 1bbbca1a7; open a workspace with `switchWorkspace` or `gotoWorkspace` instead.

export async function openMobileAgentSidebar(page: Page): Promise<void> {
  await page.getByRole("button", { name: "Open menu" }).click();
}

export async function closeMobileAgentSidebar(page: Page): Promise<void> {
  const closeButton = page.getByTestId("sidebar-close");
  await expect(closeButton).toBeInViewport({ ratio: 1, timeout: 5_000 });
  await closeButton.click();
}

// The mobile sidebar panel animates via translateX. Waiting for its first row to be fully visible
// prevents a close click from targeting a button while the panel is still moving.
export async function expectMobileAgentSidebarVisible(page: Page): Promise<void> {
  await expect(page.getByTestId("sidebar-search")).toBeInViewport({
    ratio: 1,
    timeout: 5_000,
  });
}

export async function expectMobileAgentSidebarHidden(page: Page): Promise<void> {
  await expect(page.getByTestId("sidebar-search")).not.toBeInViewport({
    timeout: 5_000,
  });
}
