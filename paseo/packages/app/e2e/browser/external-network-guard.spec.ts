import { expect, test } from "@playwright/test";
import {
  externalNetworkViolation,
  installExternalNetworkGuard,
} from "../support/helpers/external-network";

// The guard every app spec gets through support/fixtures.ts. It runs on its own context here, so
// the blocked request can be checked without failing this test.

test("serves registered public URLs locally and blocks the rest fast", async ({ browser }) => {
  const context = await browser.newContext();
  try {
    const guard = await installExternalNetworkGuard(context);
    guard.pages.serve("https://example.com/docs#section");

    const served = await context.newPage();
    await served.goto("https://example.com/docs#other");
    await expect(served).toHaveURL("https://example.com/docs#other");
    await expect(
      served.getByText("Local stand-in page for https://example.com/docs", { exact: true }),
    ).toBeVisible();

    const blocked = await context.newPage();
    const closed = blocked.waitForEvent("close");
    await blocked.goto("https://example.org/").catch(() => undefined);
    await closed;

    await served.evaluate(() =>
      fetch("https://example.net/asset.png").then(
        () => "loaded",
        () => "failed",
      ),
    );
    expect(guard.blocked()).toEqual([
      "GET https://example.org/",
      "GET https://example.net/asset.png",
    ]);
    expect(externalNetworkViolation(guard.blocked())).toContain("externalPages.serve(url)");
  } finally {
    await context.close();
  }
});
