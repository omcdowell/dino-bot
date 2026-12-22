import { expect, type Page } from "@playwright/test";
import { buildHostWorkspaceRoute } from "@/utils/host-routes";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { openCommandCenter } from "./command-center";
import { connectDaemonClient } from "./daemon-client-loader";
import { expectAppRoute } from "./route-assertions";

/**
 * Switch to a workspace inside the running app, the way a user does in the fork: search for it
 * in the command center and pick its row. The sidebar has no workspace list any more
 * (1bbbca1a7), and `page.goto` would reload the app, which navigation specs must not do.
 * The command center matches on the workspace's name, so read that from the test daemon first
 * unless the caller already knows it (a workspace on another host).
 */
export async function switchWorkspace(input: {
  page: Page;
  serverId: string;
  workspaceId: string;
  name?: string;
}): Promise<void> {
  const name = input.name ?? (await fetchWorkspaceName(input.workspaceId));
  const panel = await openCommandCenter(input.page);
  await panel.getByTestId("command-center-input").fill(name);
  await panel
    .getByTestId(`command-center-workspace-${input.serverId}:${input.workspaceId}`)
    .click();

  const targetWorkspaceRoute = buildHostWorkspaceRoute(input.serverId, input.workspaceId);
  await expectAppRoute(input.page, targetWorkspaceRoute, { timeout: 30_000 });
}

async function fetchWorkspaceName(workspaceId: string): Promise<string> {
  const client = await connectDaemonClient<
    Pick<DaemonClient, "close" | "connect" | "fetchWorkspaces">
  >({
    clientIdPrefix: "switch-workspace",
  });
  try {
    const payload = await client.fetchWorkspaces();
    const workspace = payload.entries.find((entry) => entry.id === workspaceId);
    if (!workspace) throw new Error(`Workspace not found: ${workspaceId}`);
    return workspace.name;
  } finally {
    await client.close();
  }
}

/**
 * Archive the open workspace through the Command Center's "Archive workspace" action (the git
 * actions' archive). The sidebar's archive menu and its archive shortcut were deleted with the
 * workspace list (1bbbca1a7).
 */
export async function archiveWorkspaceFromCommandCenter(page: Page): Promise<void> {
  const panel = await openCommandCenter(page);
  await panel.getByTestId("command-center-input").fill("Archive workspace");
  await panel.getByRole("button", { name: "Archive workspace" }).click();
}

/** Wait until the daemon no longer lists the workspace as active. */
export async function expectWorkspaceArchived(workspaceId: string): Promise<void> {
  const client = await connectDaemonClient<
    Pick<DaemonClient, "close" | "connect" | "fetchWorkspaces">
  >({
    clientIdPrefix: "expect-archived",
  });
  try {
    await expect
      .poll(
        async () =>
          (await client.fetchWorkspaces()).entries.some((entry) => entry.id === workspaceId),
        {
          timeout: 30_000,
        },
      )
      .toBe(false);
  } finally {
    await client.close();
  }
}

export async function expectWorkspaceHeader(
  page: Page,
  input: { title: string; subtitle: string },
): Promise<void> {
  const titleLocator = page.getByTestId("workspace-header-title").filter({ visible: true });
  const subtitleLocator = page.getByTestId("workspace-header-subtitle").filter({ visible: true });

  await expect(titleLocator.first()).toHaveText(input.title, {
    timeout: 30_000,
  });
  await expect(subtitleLocator.first()).toHaveText(input.subtitle, {
    timeout: 30_000,
  });
}

/**
 * The agent panel shows that it is reconnecting: one indicator (OB1). For the first seconds of an
 * outage that is the "Reconnecting to host" toast; once the outage holds, the connection banner
 * ("Reconnecting to <host>…") takes its place, and the toast is not drawn with it.
 */
export async function expectReconnectingToastVisible(
  page: Page,
  options?: { timeout?: number },
): Promise<void> {
  const toast = page.getByRole("alert").filter({ hasText: "Reconnecting to host" });
  const banner = page.getByTestId("connection-banner").filter({ visible: true });
  const indicator = toast.or(banner).first();
  await expect(indicator).toBeVisible({ timeout: options?.timeout ?? 30_000 });
  await expect(indicator).toContainText("Reconnecting to");
  // Never both at once: read both in one go, so the toast giving way to the banner is no race.
  const both = await page.evaluate(() => {
    const drawn = (el: Element | null) => el !== null && (el as HTMLElement).offsetParent !== null;
    const toastShown = [...document.querySelectorAll('[role="alert"]')].some(
      (el) => drawn(el) && el.textContent?.includes("Reconnecting to host"),
    );
    return toastShown && drawn(document.querySelector('[data-testid="connection-banner"]'));
  });
  expect(both, "the reconnecting toast and the connection banner are drawn together").toBe(false);
}

/** Reconnected: neither the reconnecting toast nor the connection banner is drawn. */
export async function expectReconnectingToastGone(
  page: Page,
  options?: { timeout?: number },
): Promise<void> {
  const timeout = options?.timeout ?? 30_000;
  await expect(page.getByRole("alert").filter({ hasText: "Reconnecting to host" })).toHaveCount(0, {
    timeout,
  });
  await expect(page.getByTestId("connection-banner").filter({ visible: true })).toHaveCount(0, {
    timeout,
  });
}

declare global {
  interface Window {
    __shownPanelToasts?: string[];
  }
}

export interface PanelToastLog {
  /** Test ids of every toast that entered the DOM since recording started, in order. */
  shown(): Promise<string[]>;
  expectNeverShown(testId: string): Promise<void>;
}

/**
 * Record every toast that enters the DOM from the next navigation onward. A toast can appear
 * and disappear within a few frames, so a settled `toHaveCount(0)` cannot prove one never showed.
 */
export async function recordPanelToasts(page: Page): Promise<PanelToastLog> {
  await page.addInitScript(() => {
    const shown: string[] = [];
    window.__shownPanelToasts = shown;
    const record = (node: Element) => {
      if (node.getAttribute("role") !== "alert") return;
      shown.push(node.getAttribute("data-testid") ?? "");
    };
    new MutationObserver((mutations) => {
      for (const mutation of mutations) {
        for (const node of mutation.addedNodes) {
          if (!(node instanceof Element)) continue;
          record(node);
          for (const descendant of node.querySelectorAll('[role="alert"]')) record(descendant);
        }
      }
    }).observe(document, { childList: true, subtree: true });
  });

  const shown = () => page.evaluate(() => window.__shownPanelToasts ?? []);
  return {
    shown,
    async expectNeverShown(testId: string): Promise<void> {
      expect(await shown()).not.toContain(testId);
    },
  };
}

export async function expectHostConnectingOrOffline(
  page: Page,
  options?: { timeout?: number },
): Promise<void> {
  await expect(
    page.getByText(/^Connecting$|localhost is offline|Cannot reach localhost/i),
  ).toBeVisible({ timeout: options?.timeout ?? 30_000 });
}

export async function expectMenuButtonVisible(page: Page): Promise<void> {
  await expect(page.getByTestId("menu-button")).toBeVisible();
}

export async function expectWorkspaceHeaderAbsent(page: Page): Promise<void> {
  await expect(page.getByTestId("workspace-header-title")).toHaveCount(0);
}

export function workspaceDeckEntryLocator(page: Page, serverId: string, workspaceId: string) {
  return page.getByTestId(`workspace-deck-entry-${serverId}:${workspaceId}`);
}

export async function expectWorkspaceDeckEntryCount(page: Page, count: number): Promise<void> {
  await expect(page.locator('[data-testid^="workspace-deck-entry-"]')).toHaveCount(count);
}
