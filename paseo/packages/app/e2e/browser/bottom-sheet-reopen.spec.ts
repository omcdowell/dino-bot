import { expect, test, type Page } from "../support/fixtures";
import { expectComposerVisible } from "../support/helpers/composer";
import { openAgentRoute, seedMockAgentWorkspace } from "../support/helpers/mock-agent";

const MOBILE_VIEWPORT = { width: 390, height: 844 };

async function openMockAgentAtMobileBreakpoint(page: Page) {
  await page.setViewportSize(MOBILE_VIEWPORT);
  const session = await seedMockAgentWorkspace({
    repoPrefix: "bottom-sheet-reopen-",
    title: "Bottom sheet reopen e2e",
    initialPrompt: "Prepare a bottom sheet reopen test agent.",
    model: "ten-second-stream",
  });
  await openAgentRoute(page, session);
  await expect(page.getByTestId("workspace-tab-switcher-trigger")).toBeVisible({
    timeout: 30_000,
  });
  await expectComposerVisible(page);
  await expect(page.getByRole("button", { name: /Select model/ })).toBeVisible({
    timeout: 30_000,
  });
  return session;
}

function bottomSheetBackdrop(page: Page) {
  return page.getByRole("button", { name: "Bottom sheet backdrop" }).first();
}

async function expectBottomSheetOpen(page: Page) {
  await expect(bottomSheetBackdrop(page)).toBeVisible({ timeout: 10_000 });
}

async function closeBottomSheetWithBackdrop(page: Page) {
  const backdrop = bottomSheetBackdrop(page);
  // One press, wherever the sheet is on its way up: a press is never dropped.
  await page.mouse.click(MOBILE_VIEWPORT.width / 2, 24);
  await expect(backdrop).not.toBeVisible({ timeout: 10_000 });
  // Guard against the regression where the sheet starts dismissing, then re-presents.
  await page.waitForTimeout(500);
  await expect(backdrop).not.toBeVisible({ timeout: 1_000 });
}

async function openTabSwitcher(page: Page) {
  const trigger = page.getByRole("button", { name: /Switch tabs/ });
  await trigger.click();
  await expectBottomSheetOpen(page);
}

async function openModelSelector(page: Page) {
  await page.getByRole("button", { name: /Select model/ }).click();
  await expectBottomSheetOpen(page);
  await expect(page.getByTestId("agent-controls-settings-list")).toBeVisible({ timeout: 10_000 });
}

async function dismissStackedModelPickerWithBackdrop(page: Page) {
  await page
    .getByTestId("agent-controls-settings-list")
    .getByRole("button", { name: /Select model/ })
    .click();
  const modelBrowserSheet = page.getByTestId("agent-controls-model-browser-sheet");
  await expect(modelBrowserSheet).toBeVisible();
  // Mounted, but still below the screen and maybe not measured: the press closes it all the same.
  await page.mouse.click(MOBILE_VIEWPORT.width / 2, 24);
  await expect(page.getByTestId("agent-controls-model-browser-sheet")).not.toBeVisible();
  await expect(page.getByTestId("agent-controls-model-sheet")).toBeVisible();
  await expect(page.getByTestId("agent-controls-settings-list")).toBeVisible();
}

/** Chooses a row the moment its sheet is in the page, before the browser has laid it out. */
async function chooseTabWhileSwitcherOpens(page: Page, testId: string) {
  const chosen = page.evaluate(
    (id) =>
      new Promise<void>((resolve) => {
        const observer = new MutationObserver(() => {
          const row = document.querySelector<HTMLElement>(`[data-testid="${id}"]`);
          if (!row) return;
          observer.disconnect();
          row.click();
          resolve();
        });
        observer.observe(document.body, { childList: true, subtree: true });
      }),
    testId,
  );
  await page.getByRole("button", { name: /Switch tabs/ }).click();
  await chosen;
  await expect(page.getByRole("button", { name: "Bottom sheet backdrop" })).toHaveCount(0);
}

async function openAndCloseTabSwitcherTwice(page: Page) {
  await openTabSwitcher(page);
  await closeBottomSheetWithBackdrop(page);
  await openTabSwitcher(page);
  await closeBottomSheetWithBackdrop(page);
}

async function openAndCloseModelSelectorTwice(page: Page) {
  await openModelSelector(page);
  await closeBottomSheetWithBackdrop(page);
  await openModelSelector(page);
  await closeBottomSheetWithBackdrop(page);
}

test.describe("mobile bottom sheet reopen", () => {
  test("sheets reopen and model search returns to configuration", async ({ page }) => {
    const session = await openMockAgentAtMobileBreakpoint(page);
    try {
      await test.step("tab switcher opens, closes, and reopens", async () => {
        await openAndCloseTabSwitcherTwice(page);
      });

      await test.step("tab switcher closes when a tab is chosen before it is up", async () => {
        await chooseTabWhileSwitcherOpens(page, `workspace-header-tab-agent_${session.agentId}`);
        await openAndCloseTabSwitcherTwice(page);
      });

      await test.step("model selector opens, closes, and reopens", async () => {
        await openAndCloseModelSelectorTwice(page);
      });

      await test.step("model search returns to configuration", async () => {
        await openModelSelector(page);
        const sheet = page.getByTestId("agent-controls-model-sheet");

        await dismissStackedModelPickerWithBackdrop(page);

        await page.getByTestId("model-search-all-input").click();
        const model = page.getByRole("button", { name: /^Ten second stream/ });
        await expect(model).toBeVisible({
          timeout: 10_000,
        });

        await model.click();

        await expect(sheet).toBeVisible();
        await expect(page.getByTestId("agent-controls-settings-list")).toBeVisible();
        await expect(page.getByTestId("agent-controls-model")).toContainText("Ten second stream");
        await expect(page.getByTestId("agent-controls-model-browser-sheet")).not.toBeVisible();
      });
    } finally {
      await session.cleanup();
    }
  });
});
