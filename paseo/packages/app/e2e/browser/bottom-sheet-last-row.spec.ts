import type { Locator, Page } from "@playwright/test";
import { expect, test } from "../support/fixtures";
import { expectComposerVisible } from "../support/helpers/composer";
import { lengthenFirstToolCallGroup } from "../support/helpers/long-tool-call-group";
import { openAgentRoute, seedMockAgentWorkspace } from "../support/helpers/mock-agent";
import { waitForSettledPosition } from "../support/helpers/sheet-layout";

const PHONE_VIEWPORT = { width: 390, height: 844 };
const EXTRA_CALLS = 24;
/** The list's own padding under its last row. */
const LIST_END_PADDING = 40;
/**
 * A row is 32 px high and the sheet's 60% is not a whole number of pixels, while the browser scrolls
 * by whole ones: up to a pixel of a row that is in view can lie past the edge.
 */
const WHOLE = { ratio: 0.95 };

async function readTop(locator: Locator): Promise<number> {
  return locator.evaluate((element) => element.getBoundingClientRect().top);
}

/** The row is wholly on the screen, with no more than the list's padding under it. */
async function expectAtScreenBottom(row: Locator): Promise<void> {
  await expect(row).toBeInViewport(WHOLE);
  await expect
    .poll(() => row.evaluate((element) => element.getBoundingClientRect().bottom))
    .toBeGreaterThan(PHONE_VIEWPORT.height - LIST_END_PADDING);
}

/** Tabs from the first row to the last; every element that takes focus must be on the screen. */
async function tabToLastRow(page: Page, sheet: Locator, rows: Locator): Promise<void> {
  await rows.first().getByRole("button").first().focus();
  const focused = sheet.locator(":focus");
  const lastRowFocused = rows.last().locator(":focus");
  const maximumPresses = (await rows.count()) * 2;
  for (let press = 0; press < maximumPresses; press += 1) {
    if ((await lastRowFocused.count()) > 0) return;
    await page.keyboard.press("Tab");
    await expect(focused).toBeInViewport(WHOLE);
  }
  throw new Error("Expected Tab to reach the last row");
}

async function dragSheetUp(page: Page, distance: number): Promise<void> {
  const handle = await page
    .getByRole("slider", { name: "Bottom sheet handle" })
    .first()
    .boundingBox();
  if (!handle) throw new Error("Expected the sheet's handle to be laid out");
  const x = handle.x + handle.width / 2;
  const y = handle.y + handle.height / 2;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x, y - distance, { steps: 10 });
  await page.mouse.up();
}

// The sheet opens at 60% of the screen and can be enlarged to 95%. Its content was laid out for the
// 95% at both sizes, so at 60% the last rows came to rest below the screen.
test("a sheet shows the last row of its list at its opening size and when enlarged", async ({
  page,
}) => {
  test.setTimeout(120_000);
  await page.setViewportSize(PHONE_VIEWPORT);
  await page.addInitScript(() => {
    localStorage.setItem(
      "@paseo:app-settings",
      JSON.stringify({ toolCallDetailLevel: "overview" }),
    );
  });
  const agent = await seedMockAgentWorkspace({
    repoPrefix: "bottom-sheet-last-row-",
    title: "Long tool call group",
    model: "ten-second-stream",
  });

  try {
    await lengthenFirstToolCallGroup(page, agent.agentId, EXTRA_CALLS);
    await openAgentRoute(page, agent);
    await expectComposerVisible(page);
    await agent.client.sendAgentMessage(agent.agentId, "Fill the first tool call group.");
    await page.getByTestId("tool-call-group").first().click({ timeout: 30_000 });

    const sheet = page.getByTestId("tool-call-group-sheet");
    const rows = sheet.getByTestId("tool-call-badge");
    await expect.poll(() => rows.count()).toBeGreaterThan(EXTRA_CALLS);
    // While the turn runs, every update scrolls the list to its latest row.
    await agent.client.waitForAgentUpsert(
      agent.agentId,
      (snapshot) => snapshot.status === "idle",
      60_000,
    );
    await waitForSettledPosition(sheet);
    const openingTop = await readTop(sheet);

    await test.step("a mouse wheel reaches the last row", async () => {
      await page.mouse.move(PHONE_VIEWPORT.width / 2, openingTop + 200);
      await page.mouse.wheel(0, -10_000);
      await expect(rows.first()).toBeInViewport(WHOLE);
      await page.mouse.wheel(0, 10_000);
      await expectAtScreenBottom(rows.last());
      expect(await readTop(sheet)).toBeCloseTo(openingTop, 0);
    });

    await test.step("the Tab key reaches the last row", async () => {
      await tabToLastRow(page, sheet, rows);
      expect(await readTop(sheet)).toBeCloseTo(openingTop, 0);
    });

    await test.step("the enlarged sheet gives the list its added height", async () => {
      await dragSheetUp(page, 300);
      await expect.poll(() => readTop(sheet)).toBeLessThan(openingTop - 200);
      await waitForSettledPosition(sheet);
      await expectAtScreenBottom(rows.last());
    });
  } finally {
    await agent.cleanup();
  }
});
