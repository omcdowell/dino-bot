import type { Locator, Page } from "@playwright/test";
import { expect, test } from "../support/fixtures";
import { expectComposerVisible } from "../support/helpers/composer";
import { openAgentRoute, seedMockAgentWorkspace } from "../support/helpers/mock-agent";
import { waitForSettledPosition } from "../support/helpers/sheet-layout";
import { feedToolCalls, type ToolCallFeed } from "../support/helpers/tool-call-feed";

/** More rows than either list can show at once. */
const EARLIER_CALLS = 30;
/** A row is not a whole number of pixels from the edge: see bottom-sheet-last-row.spec.ts. */
const WHOLE = { ratio: 0.95 };

/** Its turn outlasts the test. */
const RUNNING = "thirty-minute-stream";

const SCREENS = [
  { name: "narrow", viewport: { width: 390, height: 844 }, isSheet: true },
  { name: "wide", viewport: { width: 1280, height: 800 }, isSheet: false },
] as const;

interface OpenList {
  agent: Awaited<ReturnType<typeof seedMockAgentWorkspace>>;
  feed: ToolCallFeed;
  group: Locator;
  rows: Locator;
}

async function withOpenList(
  page: Page,
  { screen, model }: { screen: (typeof SCREENS)[number]; model: string },
  run: (list: OpenList) => Promise<void>,
): Promise<void> {
  await page.setViewportSize(screen.viewport);
  await page.addInitScript(() => {
    localStorage.setItem(
      "@paseo:app-settings",
      JSON.stringify({ toolCallDetailLevel: "overview" }),
    );
  });
  const agent = await seedMockAgentWorkspace({
    repoPrefix: "tool-call-overview-follow-",
    title: "Reading a running group",
    model,
  });
  try {
    const feed = await feedToolCalls(page, agent.agentId);
    await openAgentRoute(page, agent);
    await expectComposerVisible(page);
    await agent.client.sendAgentMessage(agent.agentId, "Fill the first tool call group.");
    await feed.started;
    feed.add(EARLIER_CALLS);
    const group = page.getByTestId("tool-call-group").first();
    await group.getByRole("button").first().click();
    const list = screen.isSheet ? page.getByTestId("tool-call-group-sheet") : group;
    const rows = list.getByTestId("tool-call-badge");
    await expect(rows).toHaveCount(EARLIER_CALLS + 1);
    if (screen.isSheet) await waitForSettledPosition(list);
    await run({ agent, feed, group, rows });
  } finally {
    await agent.cleanup();
  }
}

async function readTop(row: Locator): Promise<number> {
  return row.evaluate((element) => element.getBoundingClientRect().top);
}

async function readHeight(row: Locator): Promise<number> {
  return row.evaluate((element) => element.getBoundingClientRect().height);
}

/** A list that follows does so within a frame of the change; this lets several go by. */
async function letFramesPass(page: Page): Promise<void> {
  await page.evaluate(async () => {
    for (let frame = 0; frame < 10; frame += 1) {
      await new Promise((resolve) => requestAnimationFrame(resolve));
    }
  });
}

async function addCalls(page: Page, { feed, rows }: OpenList, calls: number): Promise<void> {
  const before = await rows.count();
  feed.add(calls);
  await expect(rows).toHaveCount(before + calls);
  await letFramesPass(page);
}

/** Puts the mouse over the list, turns the wheel, and waits for the list to come to rest. */
async function wheel(page: Page, { rows }: OpenList, distance: number): Promise<void> {
  const before = await readTop(rows.first());
  await page.mouse.wheel(0, distance);
  await expect.poll(() => readTop(rows.first())).not.toBe(before);
  await waitForRest(rows.first());
}

async function waitForRest(row: Locator): Promise<void> {
  await row.evaluate(async (element) => {
    let top = Number.NaN;
    let still = 0;
    while (still < 5) {
      await new Promise((resolve) => requestAnimationFrame(resolve));
      const next = element.getBoundingClientRect().top;
      still = next === top ? still + 1 : 0;
      top = next;
    }
  });
}

/** Brings the list to its latest call the way the app does, by a call arriving. */
async function startAtEnd(page: Page, list: OpenList): Promise<void> {
  await addCalls(page, list, 1);
  await expect(list.rows.last()).toBeInViewport(WHOLE);
  await list.rows.last().hover();
}

for (const screen of SCREENS) {
  test(`${screen.name}: a running group opens at its latest call`, async ({ page }) => {
    test.setTimeout(120_000);
    await withOpenList(page, { screen, model: RUNNING }, async (list) => {
      const { group, rows } = list;
      await expect(rows.last()).toBeInViewport(WHOLE);

      await test.step("also after it was closed further up", async () => {
        await rows.last().hover();
        await wheel(page, list, -10_000);
        await expect(rows.first()).toBeInViewport(WHOLE);
        const toggle = group.getByRole("button").first();
        await (screen.isSheet ? page.getByTestId("tool-call-group-sheet-close") : toggle).click();
        await expect(rows).toHaveCount(0);
        await toggle.click();
        await expect(rows.last()).toBeInViewport(WHOLE);
      });
    });
  });

  test(`${screen.name}: a running group follows its calls only while its reader is at the end`, async ({
    page,
  }, testInfo) => {
    test.setTimeout(120_000);
    await withOpenList(page, { screen, model: RUNNING }, async (list) => {
      const { rows } = list;
      await test.step("at the end, a new call is shown", async () => {
        await startAtEnd(page, list);
      });

      await test.step("a little way up, new calls do not move the list", async () => {
        await wheel(page, list, -100);
        const top = await readTop(rows.first());
        await addCalls(page, list, 1);
        await addCalls(page, list, 3);
        await testInfo.attach("scrolled-up", {
          body: await page.screenshot(),
          contentType: "image/png",
        });
        expect(await readTop(rows.first())).toBe(top);
      });

      await test.step("at the start, new calls do not move the list", async () => {
        await wheel(page, list, -10_000);
        await expect(rows.first()).toBeInViewport(WHOLE);
        const top = await readTop(rows.first());
        await addCalls(page, list, 2);
        expect(await readTop(rows.first())).toBe(top);
      });

      await test.step("back at the end, it follows again", async () => {
        await wheel(page, list, 10_000);
        await expect(rows.last()).toBeInViewport(WHOLE);
        await addCalls(page, list, 1);
        await expect(rows.last()).toBeInViewport(WHOLE);
        await addCalls(page, list, 4);
        await expect(rows.last()).toBeInViewport(WHOLE);
      });
    });
  });

  test(`${screen.name}: a call that arrives with the wheel does not undo it`, async ({ page }) => {
    test.setTimeout(120_000);
    await withOpenList(page, { screen, model: RUNNING }, async (list) => {
      const { feed, rows } = list;
      await startAtEnd(page, list);
      for (let round = 0; round < 5; round += 1) {
        const before = await rows.count();
        await Promise.all([page.mouse.wheel(0, -200), feed.add(1)]);
        await expect(rows).toHaveCount(before + 1);
        await letFramesPass(page);
        await waitForRest(rows.first());
        await expect(rows.last()).not.toBeInViewport();

        await Promise.all([page.mouse.wheel(0, 10_000), feed.add(1)]);
        await expect(rows).toHaveCount(before + 2);
        await expect(rows.last()).toBeInViewport(WHOLE);
      }
    });
  });
}

test("wide: opening a row of a finished group keeps that row where it is", async ({
  page,
}, testInfo) => {
  test.setTimeout(120_000);
  await withOpenList(
    page,
    { screen: SCREENS[1], model: "ten-second-stream" },
    async ({ agent, feed, rows }) => {
      feed.finish();
      await agent.client.waitForAgentUpsert(
        agent.agentId,
        (snapshot) => snapshot.status === "idle",
        60_000,
      );
      // The rest of the turn is below the group and has moved the chat past it.
      await rows.last().scrollIntoViewIfNeeded();
      await waitForRest(rows.first());
      await expect(rows.last()).toBeInViewport(WHOLE);

      const row = rows.nth((await rows.count()) - 6);
      const button = row.getByRole("button").first();
      await expect(row).toBeInViewport(WHOLE);
      const top = await readTop(row);
      const closedHeight = await readHeight(row);
      await button.click();
      await expect.poll(() => readHeight(row)).toBeGreaterThan(closedHeight);
      await letFramesPass(page);
      await testInfo.attach("row-opened", {
        body: await page.screenshot(),
        contentType: "image/png",
      });
      expect(await readTop(row)).toBe(top);
    },
  );
});
