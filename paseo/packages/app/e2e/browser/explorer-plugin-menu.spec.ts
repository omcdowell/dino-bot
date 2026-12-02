import { test } from "../support/fixtures";
import {
  withExplorerPanelPlugins,
  openWorkspacePanelInExplorer,
  expectIndependentExplorerPanelTabs,
  expectWorkspacePanelOpensInExplorerWithFocusedAgent,
} from "../support/helpers/explorer-plugin-menu";

test("Explorer opens and closes plugin workspace panel tabs independently", async ({
  page,
}, testInfo) => {
  await withExplorerPanelPlugins(page, async (workspace) => {
    await test.step("a plugin command opens a workspace panel in Explorer", () =>
      openWorkspacePanelInExplorer(page, workspace, testInfo));
    await test.step("different panels and plugins keep independent selection and closing", () =>
      expectIndependentExplorerPanelTabs(page, workspace));
    await test.step("a focused agent does not stop workspace panels opening in Explorer", () =>
      expectWorkspacePanelOpensInExplorerWithFocusedAgent(page, workspace, testInfo));
  });
});
