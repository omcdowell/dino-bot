/** @vitest-environment jsdom */
import { beforeEach, expect, test, vi } from "vitest";

vi.hoisted(() => {
  (globalThis as unknown as { __DEV__: boolean }).__DEV__ = false;
});

import type { OutboxRecord } from "@/stores/outbox-store";

const { useDraftStore } = await import("@/stores/draft-store");
const { buildDraftStoreKey } = await import("@/stores/draft-keys");
const { restoreOutboxRecordToComposer } = await import("./edit-handoff");

function record(overrides: Partial<OutboxRecord>): OutboxRecord {
  return {
    serverId: "srv",
    agentId: "agent",
    clientMessageId: "m1",
    text: "spoken words",
    images: [],
    attachments: [],
    composerAttachments: [],
    activeTurnBehavior: "steer",
    createdAt: 1,
    attempts: 1,
    everOnWire: false,
    nextAttemptAt: 0,
    state: "failed",
    ...overrides,
  } as OutboxRecord;
}

const draftKey = buildDraftStoreKey({ serverId: "srv", agentId: "agent" });

beforeEach(() => {
  useDraftStore.setState({ drafts: {}, createModalDraft: null });
});

test("DM1 outbox edit: a dictated message put back in the composer is still dictated", async () => {
  await restoreOutboxRecordToComposer(record({ dictated: true }));
  expect(useDraftStore.getState().getDraftInput(draftKey)?.text).toBe("spoken words");
  expect(useDraftStore.getState().drafts[draftKey]?.dictated).toBe(true);
});

test("DM1 outbox edit: a typed message put back stays typed", async () => {
  await restoreOutboxRecordToComposer(record({ text: "typed" }));
  expect(useDraftStore.getState().drafts[draftKey]?.dictated).toBeUndefined();
});
