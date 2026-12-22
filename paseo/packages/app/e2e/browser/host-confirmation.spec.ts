import { test, expect, type Page } from "../support/fixtures";
import { expectAppRoute } from "../support/helpers/route-assertions";
import {
  buildPairingLink,
  cancelHostConfirmation,
  connectToConfirmedHost,
  expectHostConfirmationFor,
  expectHostInHostPicker,
  hostConfirmation,
  openPairingLink,
  saveLinkedHostBeforeLoad,
  type LinkedHost,
} from "../support/helpers/host-confirmation";

// A connected pairing link goes to "/", which with no workspace to restore is a host's Plugins
// page (1bbbca1a74 deleted the /open-project home this used to land on).
async function expectHostHome(page: Page, options?: { timeout?: number }): Promise<void> {
  await expect
    .poll(() => new URL(page.url()).pathname, options)
    .toMatch(/^\/settings\/hosts\/[^/]+\/plugins$/);
}

// An unreachable relay: the link saves the host without connecting first.
const linkedHost: LinkedHost = {
  serverId: "srv_link_confirmation",
  relayEndpoint: "127.0.0.1:59998",
  daemonPublicKeyB64: "bGlua0NvbmZpcm1hdGlvbktleQ",
};

test("a pairing link for a new host asks before saving it", async ({ page }) => {
  const link = buildPairingLink(linkedHost);

  await test.step("Cancel saves nothing and stays on the page", async () => {
    await openPairingLink(page, link);
    await expectHostConfirmationFor(page, linkedHost);
    await cancelHostConfirmation(page);
    await expectAppRoute(page, "/settings/general");
    await expectHostInHostPicker(page, linkedHost.serverId, "not listed");
  });

  await test.step("Connect saves the host and leaves the pairing page", async () => {
    await openPairingLink(page, link);
    await expectHostConfirmationFor(page, linkedHost);
    await connectToConfirmedHost(page);
    await expectHostHome(page);
    await expectHostInHostPicker(page, linkedHost.serverId, "listed");
  });
});

test("a pairing link for a saved host connects without asking", async ({ page }) => {
  await saveLinkedHostBeforeLoad(page, linkedHost);

  await openPairingLink(page, buildPairingLink(linkedHost));

  await expectHostHome(page, { timeout: 30_000 });
  await expect(hostConfirmation(page)).toHaveCount(0);
});
