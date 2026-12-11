import { describe, expect, it } from "vitest";
import type { ReconnectTimingRecord } from "@getpaseo/client";
import { formatReconnectTimingSection, reconnectTransportLabel } from "./index";

describe("reconnectTransportLabel", () => {
  it("tells Tailscale addresses from other direct ones", () => {
    const direct = (endpoint: string) =>
      reconnectTransportLabel({ id: "c", type: "directTcp", endpoint });
    expect(direct("100.64.0.5:6767")).toBe("direct-tailnet");
    expect(direct("host.tail1.ts.net:6767")).toBe("direct-tailnet");
    expect(direct("192.168.1.5:6767")).toBe("direct");
    expect(direct("100.128.0.1:6767")).toBe("direct");
    expect(
      reconnectTransportLabel({
        id: "r",
        type: "relay",
        relayEndpoint: "relay.example.com:443",
        daemonPublicKeyB64: "a2V5",
      }),
    ).toBe("relay");
  });
});

describe("formatReconnectTimingSection", () => {
  it("counts by trigger and outcome and lists the newest records", () => {
    const rec = (id: string, outcome: ReconnectTimingRecord["outcome"]): ReconnectTimingRecord => ({
      v: 1,
      id,
      trigger: "foreground",
      at: "2026-12-01T00:00:00.000Z",
      outcome,
      ph: {},
      transport: "direct",
      e2ee: false,
      attempts: 1,
      races: 0,
      backoffMs: 0,
      tries: [],
    });
    const text = formatReconnectTimingSection(
      [
        { s: "srv", sent: true, r: rec("a", "ok") },
        { s: "srv", sent: false, r: rec("b", "ok") },
        { s: "srv", sent: false, r: rec("c", "kept") },
      ],
      2,
    );
    const lines = text.split("\n");
    expect(lines.slice(0, 3)).toEqual([
      "Reconnect timing: 3 records on this phone",
      "foreground/ok 2, foreground/kept 1",
      "Not yet on the computer: 2",
    ]);
    expect(lines.slice(3).map((line) => (JSON.parse(line) as { id: string }).id)).toEqual([
      "b",
      "c",
    ]);
  });
});
