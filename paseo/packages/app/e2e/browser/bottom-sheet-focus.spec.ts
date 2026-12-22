import { expect, test } from "../support/fixtures";
import { gotoAppShell } from "../support/helpers/app";
import { waitForSettledPosition } from "../support/helpers/sheet-layout";

const PHONE_VIEWPORT = { width: 390, height: 844 };
/** The sheet's first snap point is 65% of the screen, and its content starts under the drag handle. */
const HANDLE_HEIGHT = 24;
const CONTENT_TOP = PHONE_VIEWPORT.height * 0.35 + HANDLE_HEIGHT;

// The pairing sheet focuses its field while the sheet is still parked below the screen. The browser
// used to scroll the sheet's container to reveal the field, and the sheet came to rest that much
// too high, with an empty band under it.
test("a compact sheet that focuses a field on opening rests at its snap point", async ({
  page,
}) => {
  await page.setViewportSize(PHONE_VIEWPORT);
  await gotoAppShell(page);
  await page.goto("/pair");
  await page.getByTestId("pair-deep-link-paste").click({ timeout: 30_000 });

  await expect(page.getByTestId("pair-link-input")).toBeFocused();
  const content = page.getByRole("slider", { name: "Bottom Sheet", exact: true });
  await waitForSettledPosition(content);
  await expect.poll(async () => (await content.boundingBox())?.y).toBeCloseTo(CONTENT_TOP, 0);
});
