import { writeFileSync } from "node:fs";
import path from "node:path";
import { expect, type Locator, type Page } from "@playwright/test";
import { buildHostWorkspaceRoute } from "@/utils/host-routes";
import { openCommandCenter } from "./command-center";
import { expectAppRoute } from "./route-assertions";
import type { SeededWorkspace } from "./seed-client";
import { getServerId } from "./server-id";

function action(panel: Locator, title: string): Locator {
  const escapedTitle = title.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return panel.getByRole("button", { name: new RegExp(`^${escapedTitle}(?:\\s|$)`) });
}

export async function makeWorkspacePrimaryGitActionCommit(seeded: SeededWorkspace): Promise<void> {
  writeFileSync(path.join(seeded.repoPath, "command-center-dirty.txt"), "dirty\n");
  const refreshed = await seeded.client.checkoutRefresh(seeded.repoPath);
  if (!refreshed.success) {
    throw new Error(`Failed to refresh checkout: ${JSON.stringify(refreshed.error)}`);
  }
}

export async function openWorkspaceFromCommandCenter(
  page: Page,
  seeded: SeededWorkspace,
  title: string,
): Promise<void> {
  const panel = await openCommandCenter(page);
  await panel.getByTestId("command-center-input").fill(title);
  await action(panel, title).click();
  await expectAppRoute(page, buildHostWorkspaceRoute(getServerId(), seeded.workspaceId), {
    timeout: 30_000,
  });
}

export async function expectDefaultWorkspaceActions(panel: Locator): Promise<void> {
  await expect(panel.getByText("Workspace actions", { exact: true })).toBeVisible({
    timeout: 30_000,
  });
  // 1bbbca1a74 removed the New agent, New terminal, Home and Add project entries.
  await expect(action(panel, "Commit")).toBeVisible();
  await expect(action(panel, "New agent")).toHaveCount(0);
  await expect(action(panel, "Push")).toHaveCount(0);
  await expect(action(panel, "New terminal")).toHaveCount(0);
  await expect(action(panel, "Split pane right")).toHaveCount(0);
  await expect(action(panel, "Home")).toHaveCount(0);
  await expect(action(panel, "Add project")).toHaveCount(0);
}

export async function expectWorkspaceActionsAvailableThroughSearch(panel: Locator): Promise<void> {
  const input = panel.getByTestId("command-center-input");
  await input.fill("push");
  await expect(action(panel, "Push")).toBeVisible();

  await input.fill("schedules");
  await expect(action(panel, "Schedules")).toBeVisible();

  await input.fill("git");
  await expect.poll(() => panel.getByRole("button").count()).toBeGreaterThan(1);
}

/** Terminals went in 1bbbca1a74; Open Files is the kept action that dispatches into the workspace. */
export async function openFilesFromCommandCenter(page: Page, panel: Locator): Promise<void> {
  const explorer = page.getByTestId("workspace-explorer-sidebar");
  await expect(explorer).toHaveCount(0);
  await panel.getByTestId("command-center-input").fill("open files");
  await page.keyboard.press("Enter");
  await expect(explorer).toBeVisible();
}

export async function runWorkspaceActionFromCommandCenter(
  page: Page,
  title: string,
): Promise<void> {
  const panel = await openCommandCenter(page);
  await panel.getByTestId("command-center-input").fill(title);
  await action(panel, title).click();
}
