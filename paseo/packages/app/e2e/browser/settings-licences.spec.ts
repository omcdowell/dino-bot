import { readFileSync } from "node:fs";
import path from "node:path";
import { test, expect } from "../support/fixtures";
import { licenceRows, type LicenceData } from "@/licences/licences-model";
import { gotoAppShell, openSettings } from "../support/helpers/app";
import { expectAboutContent, openSettingsSection } from "../support/helpers/settings";

// The list ships as a text asset read when the screen opens; the last row is the last bundled package.
const data = JSON.parse(
  readFileSync(path.resolve(__dirname, "../../src/licences/licences.generated.txt"), "utf8"),
) as LicenceData;
const rows = licenceRows(data);
const lastRow = rows[rows.length - 1];
const lastText = lastRow.text?.trim().split("\n")[0] ?? "";

test("the licences screen reads the list and shows it to the last package", async ({ page }) => {
  await gotoAppShell(page);
  await openSettings(page);
  await openSettingsSection(page, "about");
  await expectAboutContent(page);

  await page.getByTestId("settings-licences").click();
  const list = page.getByTestId("licences-list");
  await expect(list).toBeVisible();
  await expect(page.getByTestId("licences-error")).toHaveCount(0);
  await expect(page.getByTestId("licence-app")).toBeVisible();

  // One jump to the end draws the end: the list must not need more jumps to fill in.
  const last = page.getByTestId(`licence-${lastRow.key}`);
  await expect(last).toHaveCount(0);
  await list.evaluate((element) => {
    element.scrollTop = element.scrollHeight;
  });
  await expect(last).toHaveCount(1);
  await last.scrollIntoViewIfNeeded();
  await expect(last).toBeInViewport({ ratio: 1 });
  await expect(last).toContainText(lastRow.title);
  // Its licence opens and reads in place.
  await last.click();
  await expect(last).toContainText(lastText);
});
