import { expect, type Locator, type Page } from "@playwright/test";

// Opens the command center / global search palette from the sidebar and returns its panel.
export async function openCommandCenter(page: Page): Promise<Locator> {
  // The shell keeps a hidden copy of the other layout's sidebar mounted.
  await page.locator('[data-testid="sidebar-search"]:visible').first().click();
  const panel = page.getByTestId("command-center-panel");
  await expect(panel).toBeVisible({ timeout: 30_000 });
  return panel;
}

export async function closeCommandCenter(page: Page): Promise<void> {
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("command-center-panel")).not.toBeVisible();
}
