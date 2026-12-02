import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, type Page, type TestInfo } from "@playwright/test";
import { gotoWorkspace } from "./launcher";
import { buildAgentRoute } from "./mock-agent";
import { connectNewWorkspaceDaemonClient } from "./new-workspace";
import { pluginRequirements } from "./plugin-fixture";
import { seedWorkspace } from "./seed-client";
import { runWorkspaceActionFromCommandCenter } from "./command-center-workspace-actions";
import { ensureExplorerSidebar } from "./workspace-tabs";

type ExplorerPanelWorkspace = Awaited<ReturnType<typeof seedWorkspace>>;

async function writePanelPlugin(id: string, title: string) {
  const directory = await mkdtemp(path.join(tmpdir(), "paseo-explorer-menu-"));
  await writeFile(
    path.join(directory, "paseo-plugin.json"),
    JSON.stringify({ id, requirements: pluginRequirements }),
  );
  await writeFile(
    path.join(directory, "index.client.tsx"),
    `
import React from "react";
import { Text } from "react-native";
export default function contribute(client) {
  client.addWorkspacePanel({ id: "review", title: ${JSON.stringify(title)}, icon: "Blocks", context: "workspace", locations: ["workspace", "explorer"], Component: ({ workspaceId }) => <Text>{${JSON.stringify(title)} + " workspace " + workspaceId}</Text> });
  client.addWorkspacePanel({ id: "summary", title: ${JSON.stringify(`${title} summary`)}, icon: "Blocks", context: "workspace", locations: ["explorer"], Component: () => <Text>Summary content</Text> });
  client.addWorkspacePanel({ id: "main", title: ${JSON.stringify(`${title} main only`)}, icon: "Blocks", context: "workspace", Component: () => null });
  client.addWorkspacePanel({ id: "agent", title: ${JSON.stringify(`${title} agent`)}, icon: "Blocks", context: "agent", locations: ["explorer"], Component: () => null });
  client.addCommandCenterItem({ id: "open-review", title: ${JSON.stringify(`Open ${title} in Explorer`)}, icon: "Blocks", context: "workspace", onSelect({ openPanel }) { openPanel("review", { location: "explorer" }); } });
  client.addCommandCenterItem({ id: "open-summary", title: ${JSON.stringify(`Open ${title} summary in Explorer`)}, icon: "Blocks", context: "workspace", onSelect({ openPanel }) { openPanel("summary", { location: "explorer" }); } });
  client.addCommandCenterItem({ id: "open-agent", title: ${JSON.stringify(`Open ${title} agent in Explorer`)}, icon: "Blocks", context: "agent", onSelect({ openPanel }) { openPanel("agent", { location: "explorer" }); } });
  return () => {};
}`,
  );
  return directory;
}

/**
 * Open a plugin panel in Explorer through the plugin's own command-center item. Explorer's
 * "+" launcher menu was deleted (1bbbca1a7); plugins open Explorer panels with
 * `openPanel(id, { location: "explorer" })`.
 */
async function openInExplorer(page: Page, title: string) {
  await ensureExplorerSidebar(page);
  await runWorkspaceActionFromCommandCenter(page, title);
  await expect(page.getByTestId("command-center-panel")).not.toBeVisible();
}

function explorerTabs(page: Page) {
  return page.getByTestId("workspace-explorer-sidebar").getByTestId("workspace-tabs-row");
}

export async function withExplorerPanelPlugins(
  page: Page,
  run: (workspace: ExplorerPanelWorkspace) => Promise<void>,
) {
  const client = await connectNewWorkspaceDaemonClient({ ownProjects: false });
  const previousConfig = await client.getDaemonConfig();
  const workspace = await seedWorkspace({ repoPrefix: "explorer-plugin-menu-" });
  const first = await writePanelPlugin("explorer-review", "Review");
  const second = await writePanelPlugin("explorer-other", "Other review");
  try {
    await client.patchDaemonConfig({ pluginsEnabled: true });
    await client.installDirectoryPlugin(first);
    await client.installDirectoryPlugin(second);
    await page.setViewportSize({ width: 1280, height: 900 });
    await gotoWorkspace(page, workspace.workspaceId);

    await run(workspace);
  } finally {
    await client.removePlugin("explorer-review");
    await client.removePlugin("explorer-other");
    await client.patchDaemonConfig({
      pluginsEnabled: previousConfig.config.pluginsEnabled ?? false,
    });
    await client.close();
    await workspace.cleanup();
    await rm(first, { recursive: true, force: true });
    await rm(second, { recursive: true, force: true });
  }
}

export async function openWorkspacePanelInExplorer(
  page: Page,
  workspace: ExplorerPanelWorkspace,
  testInfo: TestInfo,
) {
  await openInExplorer(page, "Open Review in Explorer");
  const explorer = page.getByTestId("workspace-explorer-sidebar");
  await expect(
    explorer.getByText(`Review workspace ${workspace.workspaceId}`, { exact: true }),
  ).toBeVisible();
  await expect(
    explorerTabs(page).getByRole("button", { name: "Review", exact: true }),
  ).toBeVisible();
  await testInfo.attach("explorer-panel", {
    body: await page.screenshot({ path: testInfo.outputPath("explorer-panel.png") }),
    contentType: "image/png",
  });
}

export async function expectIndependentExplorerPanelTabs(
  page: Page,
  workspace: ExplorerPanelWorkspace,
) {
  await openInExplorer(page, "Open Other review in Explorer");
  await expect(
    page.getByText(`Other review workspace ${workspace.workspaceId}`, { exact: true }),
  ).toBeVisible();
  await openInExplorer(page, "Open Review summary in Explorer");
  const tabs = explorerTabs(page);
  await expect(tabs.getByRole("button", { name: "Review", exact: true })).toBeVisible();
  await expect(tabs.getByRole("button", { name: "Other review", exact: true })).toBeVisible();
  await expect(tabs.getByRole("button", { name: "Review summary", exact: true })).toBeVisible();
  await tabs
    .getByRole("button", { name: "Review", exact: true })
    .click({ button: "right", position: { x: 12, y: 13 } });
  await page.getByRole("menuitem", { name: "Close", exact: true }).click();
  await expect(tabs.getByRole("button", { name: "Review", exact: true })).toHaveCount(0);
  await expect(tabs.getByRole("button", { name: "Other review", exact: true })).toBeVisible();
  await expect(tabs.getByRole("button", { name: "Review summary", exact: true })).toBeVisible();
  // Reopening a panel that is already open selects its tab instead of adding a second one.
  await openInExplorer(page, "Open Other review in Explorer");
  await expect(tabs.getByRole("button", { name: "Other review", exact: true })).toHaveCount(1);
}

export async function expectWorkspacePanelOpensInExplorerWithFocusedAgent(
  page: Page,
  workspace: ExplorerPanelWorkspace,
  testInfo: TestInfo,
) {
  const agent = await workspace.client.createAgent({
    provider: "mock",
    cwd: workspace.repoPath,
    workspaceId: workspace.workspaceId,
    title: "Focused agent",
    model: "ten-second-stream",
    modeId: "load-test",
  });
  await page.goto(buildAgentRoute(workspace.workspaceId, agent.id));
  await expect(
    page.getByTestId(`workspace-tab-agent_${agent.id}`).filter({ visible: true }),
  ).toHaveAttribute("aria-selected", "true");
  await openInExplorer(page, "Open Review in Explorer");
  await expect(
    page.getByText(`Review workspace ${workspace.workspaceId}`, { exact: true }),
  ).toBeVisible();
  await testInfo.attach("workspace-panel-with-focused-agent", {
    body: await page.screenshot({
      path: testInfo.outputPath("workspace-panel-with-focused-agent.png"),
    }),
    contentType: "image/png",
  });
}
