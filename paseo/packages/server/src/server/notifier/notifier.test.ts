import pino from "pino";
import { describe, expect, it } from "vitest";
import { DEDUPE_MS, Notifier, type Notification, type NotifyTransport } from "./notifier.js";

function recordingTransport(
  id: string,
  devices: number,
): NotifyTransport & { got: Notification[] } {
  const got: Notification[] = [];
  return {
    id,
    got,
    devices: () => devices,
    async deliver(notification) {
      got.push(notification);
      return devices;
    },
  };
}

function setup() {
  let now = Date.parse("2026-12-04T12:00:00Z");
  const notifier = new Notifier({ logger: pino({ level: "silent" }), now: () => now });
  return { notifier, advance: (ms: number) => (now += ms) };
}

const message: Notification = {
  source: "bots",
  sender: "rex",
  urgency: "message",
  title: "Rex",
  body: "done",
};

describe("Notifier", () => {
  it("delivers one notification to every transport that holds a device", async () => {
    const { notifier } = setup();
    const expo = recordingTransport("expo", 1);
    const apns = recordingTransport("plugin:paseo-apns", 2);
    const empty = recordingTransport("plugin:other", 0);
    for (const t of [expo, apns, empty]) notifier.addTransport(t);
    const outcome = await notifier.notify(message);
    expect(outcome).toEqual({ kind: "sent", sent: 3, nextSlotAt: "2026-12-04T12:10:00.000Z" });
    expect([expo.got.length, apns.got.length, empty.got.length]).toEqual([1, 1, 0]);
  });

  it("limits messages per sender (or limit key) and lets attention through", async () => {
    const { notifier, advance } = setup();
    notifier.addTransport(recordingTransport("expo", 1));
    expect((await notifier.notify(message)).kind).toBe("sent");
    const limited = await notifier.notify(message);
    expect(limited).toMatchObject({ kind: "rate_limited", retryInSeconds: 600 });
    expect((await notifier.notify({ ...message, sender: "worker:w", limitKey: "rex" })).kind).toBe(
      "rate_limited",
    );
    expect((await notifier.notify({ ...message, sender: "blue" })).kind).toBe("sent");
    expect((await notifier.notify({ ...message, urgency: "attention" })).kind).toBe("sent");
    advance(10 * 60_000);
    expect((await notifier.notify(message)).kind).toBe("sent");
  });

  it("drops the same collapse id within a minute", async () => {
    const { notifier, advance } = setup();
    const expo = recordingTransport("expo", 1);
    notifier.addTransport(expo);
    const attention = { ...message, urgency: "attention" as const, collapseId: "agent-1" };
    expect((await notifier.notify(attention)).kind).toBe("sent");
    expect(await notifier.notify(attention)).toEqual({ kind: "duplicate" });
    advance(DEDUPE_MS);
    expect((await notifier.notify(attention)).kind).toBe("sent");
    expect(expo.got).toHaveLength(2);
  });

  it("refuses without a device and does not take the slot when nothing was delivered", async () => {
    const { notifier } = setup();
    expect((await notifier.notify(message)).kind).toBe("no_device");
    const broken: NotifyTransport = {
      id: "broken",
      devices: () => 1,
      deliver: async () => {
        throw new Error("APNs down");
      },
    };
    const remove = notifier.addTransport(broken);
    expect(await notifier.notify(message)).toEqual({
      kind: "failed",
      message: "broken: APNs down",
    });
    remove();
    notifier.addTransport(recordingTransport("expo", 1));
    expect((await notifier.notify(message)).kind).toBe("sent");
  });
});
