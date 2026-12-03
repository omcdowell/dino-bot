import { useCallback, useMemo } from "react";
import { useShallow } from "zustand/react/shallow";
import type {
  PluginDraft,
  PluginDraftOptions,
  PluginOutbox,
  PluginOutboxMessage,
  PluginOutboxOptions,
} from "@getpaseo/plugin/client/react-native";
import {
  enqueuePluginOutboxMessage,
  getOutboxSender,
  settlePluginOutboxRecord,
} from "@/composer/outbox/sender";
import { useDraftStore } from "@/stores/draft-store";
import { pluginOutboxTarget, useOutboxStore, type OutboxRecord } from "@/stores/outbox-store";
import { usePluginInstallationId } from "../installation-context";

/**
 * The app's outbox for a plugin composer: the same saved outbox, sender, retries and message IDs
 * as an agent composer (composer/outbox/sender.ts), delivered to one of the plugin's RPC methods.
 */
export function usePluginOutbox(options: PluginOutboxOptions): PluginOutbox {
  const { serverId, key } = options;
  const pluginId = usePluginInstallationId();
  const target = pluginOutboxTarget(pluginId, key);
  const records = useOutboxStore(
    useShallow((state) =>
      state.records.filter(
        (record) =>
          record.serverId === serverId &&
          record.agentId === target &&
          record.state !== "cancelling",
      ),
    ),
  );
  const messages = useMemo(() => records.map(toMessage), [records]);

  const send = useCallback<PluginOutbox["send"]>(
    async (input) => {
      const record = await enqueuePluginOutboxMessage({
        serverId,
        pluginId,
        key,
        method: input.method,
        input: input.input,
        text: input.text,
        ...(input.dictated ? { dictated: true } : {}),
      });
      return record.clientMessageId;
    },
    [key, pluginId, serverId],
  );
  const retry = useCallback<PluginOutbox["retry"]>(async (id) => {
    const sender = getOutboxSender();
    const record = useOutboxStore.getState().records.find((r) => r.clientMessageId === id);
    if (!sender || !record) return;
    if (record.state === "failed" || record.state === "unknown") await sender.resend(id);
    else sender.retryNow(record.serverId);
  }, []);
  const remove = useCallback<PluginOutbox["remove"]>(async (id) => {
    await getOutboxSender()?.delete(id);
  }, []);
  const settle = useCallback<PluginOutbox["settle"]>((id) => settlePluginOutboxRecord(id), []);

  return { messages, send, retry, remove, settle };
}

function messageState(state: OutboxRecord["state"]): PluginOutboxMessage["state"] {
  if (state === "taken") return "sent";
  if (state === "failed" || state === "unknown") return "failed";
  return "sending";
}

function toMessage(record: OutboxRecord): PluginOutboxMessage {
  const state = messageState(record.state);
  return {
    id: record.clientMessageId,
    text: record.text,
    state,
    error: record.lastError ?? null,
    output: record.state === "taken" ? (record.output ?? null) : null,
    createdAt: record.createdAt,
  };
}

/** The draft key in the app's draft store (saved like an agent composer's draft). */
export function pluginDraftKey(serverId: string, pluginId: string, key: string): string {
  return `plugin:${serverId}:${pluginId}:${key}`;
}

/** A plugin composer's unsent text, kept in the app's saved drafts across reloads and restarts. */
export function usePluginDraft(options: PluginDraftOptions): PluginDraft {
  const pluginId = usePluginInstallationId();
  const draftKey = pluginDraftKey(options.serverId, pluginId, options.key);
  const text = useDraftStore((state) => {
    const record = state.drafts[draftKey];
    return record?.lifecycle === "active" ? record.input.text : "";
  });
  const dictated = useDraftStore((state) => state.drafts[draftKey]?.dictated === true);
  const setText = useCallback(
    (next: string) => useDraftStore.getState().editDraftText({ draftKey, text: next }),
    [draftKey],
  );
  const markDictated = useCallback(
    () => useDraftStore.getState().markDraftDictated({ draftKey }),
    [draftKey],
  );
  return { text, setText, dictated, markDictated };
}
