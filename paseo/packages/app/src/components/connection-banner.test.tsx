/**
 * @vitest-environment jsdom
 */
import { i18n as testI18n } from "@/i18n/i18next";
import React from "react";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import type { ConnectionFaultView } from "@/hooks/use-connection-fault";
import { ConnectionBanner } from "./connection-banner";
import { TimelineSyncStatus } from "@/timeline/sync-status";

void testI18n;

const RAW_ERROR = "The operation couldn’t be completed. Socket is not connected";
const LONG_HOST = "Someone’s MacBook Pro with a really rather long host name";

function hostOutage(reason: string, waiting = 0): ConnectionFaultView {
  return {
    serverId: "host-1",
    link: "daemon",
    reason,
    params: {
      host: LONG_HOST,
      ...(reason === "daemonOfflineWithError" ? { error: RAW_ERROR } : {}),
    },
    waiting,
  };
}

const RECONNECTING = { status: "reconnecting" } as const;
const noop = () => {};
const PROVIDER_FAULT: ConnectionFaultView = {
  serverId: "host-1",
  link: "provider",
  reason: "providerUnreachable",
  params: { host: "box", error: "getaddrinfo ENOTFOUND api.example.com" },
  waiting: 0,
};

/** The agent panel's wiring: one fault value for the banner and the sync toast. */
function Panel({ fault }: { fault: ConnectionFaultView | null }) {
  return (
    <>
      <ConnectionBanner serverId="host-1" fault={fault} />
      <TimelineSyncStatus
        sync={RECONNECTING}
        toast={null}
        onDismiss={noop}
        connectionBannerShown={fault !== null}
      />
    </>
  );
}

describe("the agent panel's connection indicators (OB1)", () => {
  afterEach(() => cleanup());

  it("shows the reconnecting toast alone before the banner is up", () => {
    render(<Panel fault={null} />);
    expect(screen.queryByTestId("connection-banner")).toBeNull();
    expect(screen.getByTestId("agent-reconnecting-toast").textContent).toBe("Reconnecting to host");
  });

  it.each(["daemonReconnecting", "daemonOffline", "daemonOfflineWithError"])(
    "never draws the toast with the banner, and the banner says %s in plain words",
    (reason) => {
      render(<Panel fault={hostOutage(reason, 2)} />);
      expect(screen.getByTestId("connection-banner")).toBeTruthy();
      expect(screen.queryByTestId("agent-reconnecting-toast")).toBeNull();
      const text = screen.getByTestId("connection-banner-text-one-line").textContent;
      expect(text).toBe(`Reconnecting to ${LONG_HOST}…`);
      const banner = screen.getByTestId("connection-banner");
      expect(banner.textContent).not.toContain("Socket is not connected");
      expect(banner.textContent).not.toContain("Offline:");
      expect(banner.textContent).toContain("2 waiting");
    },
  );

  it("keeps a provider's raw error off the banner", () => {
    render(<Panel fault={PROVIDER_FAULT} />);
    const banner = screen.getByTestId("connection-banner");
    expect(banner.textContent).toBe("box: The provider is unreachable from the host");
  });
});
