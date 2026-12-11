import type {
  ActiveTurnBehavior,
  AgentAttachment,
  ImageUploadRef,
} from "@getpaseo/protocol/messages";
import type { AttachmentMetadata } from "@/attachments/types";
import { resolveWireTurnBehavior } from "@/composer/input/state";
import { restoreOutboxRecordToComposer } from "@/composer/outbox/edit-handoff";
import { generateMessageId } from "@/types/stream";
import {
  clearOutboxUploadProgress,
  INLINE_IMAGES_MAX_BYTES,
  InlineImagesTooLargeError,
  inlineImagesByteSize,
  setOutboxUploadProgress,
} from "@/composer/outbox/image-uploads";
import {
  addOutboxRecord,
  getOutboxRecord,
  isOutboxRecordUnsaved,
  onOutboxChanged,
  removeOutboxRecord,
  updateOutboxRecord,
  useOutboxStore,
  pluginOutboxTarget,
  type OutboxRecord,
  type OutboxRowPosition,
} from "@/stores/outbox-store";

/**
 * Delivers the saved outbox (stores/outbox-store.ts) to the daemon.
 *
 * - Per agent, in order: message n+1 goes only once message n has at least a single tick, so
 *   the agent gets them in the order they were typed.
 * - Retries transport failures for ever (1 s doubling to 30 s, ±20 %), whatever the age; the
 *   same message ID and an identical payload every time, so the daemon's receipts dedupe.
 * - Nothing goes while the host is offline; an online edge resets the backoff.
 * - A pending delete (cancel) goes before any retry, and a message being deleted is never resent.
 */

export interface OutboxSendClient {
  sendAgentMessage: (
    agentId: string,
    text: string,
    options: {
      messageId: string;
      activeTurnBehavior?: ActiveTurnBehavior;
      images: Array<{ data: string; mimeType: string }>;
      imageUploads?: ImageUploadRef[];
      attachments: AgentAttachment[];
      dictated?: boolean;
      onReceived?: () => void;
    },
  ) => Promise<{ disposition?: string; row?: OutboxRowPosition } | void>;
  /** Chunked binary upload (file.upload); photos go this way on hosts with imageUploads. */
  uploadFile?: (input: {
    fileName: string;
    mimeType: string;
    bytes: Uint8Array;
    /** R11: same key on a retry = continue from the bytes the host already holds. */
    resumeKey?: string;
    onProgress?: (sentBytes: number, totalBytes: number) => void;
  }) => Promise<{
    file: { id: string; fileName: string; mimeType: string } | null;
    error: string | null;
  }>;
  cancelAgentMessage?: (
    agentId: string,
    messageId: string,
  ) => Promise<{ result: "cancelled" | "too_late" | "failed"; error: string | null }>;
  forceQueuedAgentMessage?: (
    agentId: string,
    messageId: string,
  ) => Promise<{ result: "forced" | "not_queued" | "failed"; error: string | null }>;
  /** A plugin server's RPC (plugin outbox records). */
  invokePluginRpc?: (pluginId: string, method: string, input: unknown) => Promise<unknown>;
}

export interface OutboxHostFeatures {
  messageReceivedAck: boolean;
  agentMessageQueue: boolean;
  /**
   * false while the daemon's handshake (server_info) is not known yet. Then a "queue" message goes
   * as queue: only a daemon known to lack agentMessageQueue gets a steer instead.
   */
  handshaken?: boolean;
  /** The daemon reads photos sent ahead with file.upload (send_agent_message imageUploads). */
  imageUploads?: boolean;
}

export interface OutboxSenderHost {
  getClient: (serverId: string) => OutboxSendClient | null;
  isOnline: (serverId: string) => boolean;
  features: (serverId: string) => OutboxHostFeatures;
  /** True while the daemon's queue snapshot for the agent lists this message. */
  daemonHolds: (serverId: string, agentId: string, messageId: string) => boolean;
  encodeImages: (
    images: AttachmentMetadata[],
  ) => Promise<Array<{ data: string; mimeType: string }> | undefined>;
  /** A photo's bytes from the attachment store (native read, no base64 on the JS thread). */
  readImageBytes?: (image: AttachmentMetadata) => Promise<Uint8Array>;
  /** Called with each photo's bytes before it goes up (lists it as sent from this device). */
  onImageBytes?: (image: AttachmentMetadata, bytes: Uint8Array) => Promise<unknown>;
  /**
   * Puts a message's text and images back into its agent's composer draft (Edit). Must throw
   * when they did not land: the message is deleted only after this resolves.
   */
  restoreForEdit?: (record: OutboxRecord) => Promise<void>;
  now?: () => number;
  random?: () => number;
  setTimer?: (callback: () => void, delayMs: number) => unknown;
  clearTimer?: (handle: unknown) => void;
}

const BACKOFF_BASE_MS = 1000;
const BACKOFF_MAX_MS = 30_000;
const BACKOFF_JITTER = 0.2;
/** A record the daemon should hold or have finished is re-sent (deduped) to learn its fate. */
const SETTLE_RETRY_MS = 5000;

export type OutboxSendErrorKind = "transport" | "unknown" | "cancelled" | "rejected";

export function classifyOutboxSendError(error: unknown): OutboxSendErrorKind {
  const message = error instanceof Error ? error.message : String(error);
  if (message.includes("agent_request_outcome_unknown")) return "unknown";
  // The plugin is reloading or not started yet on the daemon: it comes back, so wait for it.
  if (message.startsWith("Plugin is not available")) return "transport";
  if (message === "cancelled") return "cancelled";
  if (error instanceof Error && error.name === "DaemonConnectionError") return "transport";
  if (
    /transport|connection|disconnect|timed out|timeout|socket|closed|offline|network|not connected/i.test(
      message,
    )
  ) {
    return "transport";
  }
  return "rejected";
}

export function outboxBackoffMs(attempts: number, random: () => number = Math.random): number {
  const base = Math.min(BACKOFF_BASE_MS * 2 ** Math.max(0, attempts - 1), BACKOFF_MAX_MS);
  return Math.round(base * (1 + (random() * 2 - 1) * BACKOFF_JITTER));
}

/** Shown on the failed bubble; the host is too old to take photos one by one. */
export const INLINE_TOO_LARGE_MESSAGE =
  "Too many photos for this host in one message. Update the host, or send fewer at a time.";

function extensionFor(mimeType: string): string {
  if (mimeType === "image/png") return ".png";
  if (mimeType === "image/jpeg") return ".jpg";
  return "";
}

const OPEN_STATES = new Set<OutboxRecord["state"]>(["outbox", "received", "queued"]);

export class OutboxSender {
  private readonly inFlight = new Set<string>();
  /** Cancels go even while the send is in flight: the daemon tombstones an unseen ID. */
  private readonly cancelsInFlight = new Set<string>();
  private timer: unknown = null;
  private timerAt = Infinity;
  private scheduled = false;
  private readonly now: () => number;
  private readonly random: () => number;
  private readonly setTimer: (callback: () => void, delayMs: number) => unknown;
  private readonly clearTimer: (handle: unknown) => void;
  private readonly restoreForEdit: (record: OutboxRecord) => Promise<void>;
  private readonly unsubscribe: () => void;
  private disposed = false;

  constructor(private readonly host: OutboxSenderHost) {
    this.now = host.now ?? Date.now;
    this.random = host.random ?? Math.random;
    this.setTimer = host.setTimer ?? ((callback, delayMs) => setTimeout(callback, delayMs));
    this.clearTimer =
      host.clearTimer ?? ((handle) => clearTimeout(handle as ReturnType<typeof setTimeout>));
    this.restoreForEdit = host.restoreForEdit ?? restoreOutboxRecordToComposer;
    this.unsubscribe = onOutboxChanged(() => this.kick());
  }

  dispose(): void {
    this.disposed = true;
    this.unsubscribe();
    if (this.timer !== null) this.clearTimer(this.timer);
    this.timer = null;
  }

  isInFlight(clientMessageId: string): boolean {
    return this.inFlight.has(clientMessageId);
  }

  /** Look at the outbox again soon (coalesced). */
  kick(): void {
    if (this.disposed || this.scheduled) return;
    this.scheduled = true;
    queueMicrotask(() => {
      this.scheduled = false;
      this.run();
    });
  }

  /** The host came online: retry everything now. */
  hostOnline(serverId: string): void {
    this.retryNow(serverId);
  }

  /** Drop the backoff and retry now, for one host or (network regained) all of them. */
  retryNow(serverId?: string): void {
    for (const record of useOutboxStore.getState().records) {
      if ((serverId === undefined || record.serverId === serverId) && record.nextAttemptAt > 0) {
        void updateOutboxRecord(record.clientMessageId, { nextAttemptAt: 0 });
      }
    }
    this.kick();
  }

  run(): void {
    if (this.disposed) return;
    const records = useOutboxStore.getState().records;
    const byAgent = new Map<string, OutboxRecord[]>();
    for (const record of records) {
      const key = `${record.serverId}\u0000${record.agentId}`;
      const list = byAgent.get(key);
      if (list) list.push(record);
      else byAgent.set(key, [record]);
    }
    let wakeAt = Infinity;
    for (const list of byAgent.values()) {
      const serverId = list[0].serverId;
      if (!this.host.isOnline(serverId)) continue;
      const client = this.host.getClient(serverId);
      if (!client) continue;
      wakeAt = Math.min(wakeAt, this.runAgent(client, list));
    }
    this.armTimer(wakeAt);
  }

  private runAgent(client: OutboxSendClient, list: OutboxRecord[]): number {
    const now = this.now();
    let wakeAt = Infinity;
    // Deletes first: they must reach the daemon before any retry of the same message.
    for (const record of list) {
      if (record.state !== "cancelling" || this.cancelsInFlight.has(record.clientMessageId)) {
        continue;
      }
      if (record.nextAttemptAt > now) {
        wakeAt = Math.min(wakeAt, record.nextAttemptAt);
        continue;
      }
      void this.cancel(client, record);
    }
    for (const record of list) {
      if (!OPEN_STATES.has(record.state)) continue;
      // Not on disk yet (PL1): wait, and keep the order. Its save wakes the sender.
      if (isOutboxRecordUnsaved(record.clientMessageId)) break;
      if (this.inFlight.has(record.clientMessageId)) {
        if (record.state === "outbox") break;
        continue;
      }
      if (
        record.state === "queued" &&
        this.host.daemonHolds(record.serverId, record.agentId, record.clientMessageId)
      ) {
        continue;
      }
      if (record.nextAttemptAt > now) {
        wakeAt = Math.min(wakeAt, record.nextAttemptAt);
        if (record.state === "outbox") break;
        continue;
      }
      void this.send(client, record);
      // Later messages wait until this one has a single tick.
      if (record.state === "outbox") break;
    }
    return wakeAt;
  }

  private armTimer(wakeAt: number): void {
    if (wakeAt === Infinity) return;
    if (this.timer !== null && this.timerAt <= wakeAt) return;
    if (this.timer !== null) this.clearTimer(this.timer);
    this.timerAt = wakeAt;
    this.timer = this.setTimer(
      () => {
        this.timer = null;
        this.timerAt = Infinity;
        this.run();
      },
      Math.max(0, wakeAt - this.now()),
    );
  }

  private wireTurnBehavior(record: OutboxRecord): ActiveTurnBehavior {
    const features = this.host.features(record.serverId);
    if (features.handshaken === false) return record.activeTurnBehavior;
    return resolveWireTurnBehavior(record.activeTurnBehavior, features.agentMessageQueue);
  }

  private async send(client: OutboxSendClient, record: OutboxRecord): Promise<void> {
    const id = record.clientMessageId;
    this.inFlight.add(id);
    const attempts = record.attempts + 1;
    try {
      // Saved before the request can reach the socket: from here a delete needs the daemon.
      await updateOutboxRecord(id, {
        attempts,
        everOnWire: true,
        sentAt: record.sentAt ?? this.now(),
        nextAttemptAt: record.state === "outbox" ? 0 : this.now() + SETTLE_RETRY_MS,
      });
      if (getOutboxRecord(id)?.state === "cancelling") return;
      if (record.plugin) {
        await this.sendToPlugin(client, record, record.plugin);
        return;
      }
      const photos = await this.preparePhotos(client, record);
      if (photos === "cancelled") return;
      const result = await client.sendAgentMessage(record.agentId, record.text, {
        messageId: id,
        // The mode chosen at Send, however late this drains: a plain send queues behind a turn
        // that started meanwhile, and only "Send now" steers.
        activeTurnBehavior: this.wireTurnBehavior(record),
        ...photos,
        attachments: record.attachments,
        ...(record.dictated ? { dictated: true } : {}),
        onReceived: () => {
          if (getOutboxRecord(id)?.state === "outbox")
            void updateOutboxRecord(id, { state: "received" });
        },
      });
      const current = getOutboxRecord(id);
      if (!current || current.state === "cancelling") return;
      const disposition = result ? result.disposition : undefined;
      const row = result ? result.row : undefined;
      await updateOutboxRecord(id, {
        state: disposition === "queued" ? "queued" : "taken",
        lastError: undefined,
        ...(row && disposition !== "queued" ? { row } : {}),
        nextAttemptAt:
          disposition === "queued"
            ? this.now() + Math.max(SETTLE_RETRY_MS, outboxBackoffMs(attempts, this.random))
            : 0,
      });
    } catch (error) {
      await this.handleSendError(record, error);
    } finally {
      clearOutboxUploadProgress(id);
      this.inFlight.delete(id);
      this.kick();
    }
  }

  /**
   * A plugin message: the plugin's method gets the same clientMessageId every attempt and
   * answers a repeat without posting twice. Taken once it answers; the plugin settles the record
   * when its own view shows the message (settlePluginOutboxRecord).
   */
  private async sendToPlugin(
    client: OutboxSendClient,
    record: OutboxRecord,
    plugin: NonNullable<OutboxRecord["plugin"]>,
  ): Promise<void> {
    if (!client.invokePluginRpc) throw new Error("This host cannot take plugin messages");
    const id = record.clientMessageId;
    const output = await client.invokePluginRpc(plugin.pluginId, plugin.method, {
      ...plugin.input,
      clientMessageId: id,
    });
    if (!getOutboxRecord(id)) return;
    await updateOutboxRecord(id, {
      state: "taken",
      output,
      lastError: undefined,
      nextAttemptAt: 0,
    });
  }

  /**
   * The photos for one attempt. On a host with imageUploads each photo goes up on its own as a
   * chunked file upload (the socket stays live and the UI keeps running between chunks), its
   * upload id saved on the record so a retry sends only the rest; the message then names them.
   * Older hosts get them inline, unless that frame could never fit through the daemon's socket.
   */
  private async preparePhotos(
    client: OutboxSendClient,
    record: OutboxRecord,
  ): Promise<
    | { images: Array<{ data: string; mimeType: string }>; imageUploads?: ImageUploadRef[] }
    | "cancelled"
  > {
    if (record.images.length === 0) return { images: [] };
    const readImageBytes = this.host.readImageBytes;
    if (
      !this.host.features(record.serverId).imageUploads ||
      !client.uploadFile ||
      !readImageBytes
    ) {
      // COMPAT(imageUploads): hosts before v0.11.3 take photos inline only; remove after 2027-05-20.
      const byteSize = inlineImagesByteSize(record.images);
      if (byteSize > INLINE_IMAGES_MAX_BYTES) throw new InlineImagesTooLargeError(byteSize);
      return { images: (await this.host.encodeImages(record.images)) ?? [] };
    }
    const id = record.clientMessageId;
    const refs: ImageUploadRef[] = [];
    for (const [index, image] of record.images.entries()) {
      const saved = getOutboxRecord(id);
      if (!saved || saved.state === "cancelling") return "cancelled";
      const done = saved.uploadedImages?.[image.id];
      if (done) {
        refs.push(done);
        continue;
      }
      const bytes = await readImageBytes(image);
      await this.host.onImageBytes?.(image, bytes);
      const progress = { index: index + 1, count: record.images.length };
      setOutboxUploadProgress(id, { ...progress, sentBytes: 0, totalBytes: bytes.byteLength });
      // Called on the client: DaemonClient.uploadFile is a method and needs its `this`.
      const response = await client.uploadFile({
        fileName: image.fileName ?? `photo-${index + 1}${extensionFor(image.mimeType)}`,
        mimeType: image.mimeType,
        bytes,
        resumeKey: `${id}:${image.id}`,
        onProgress: (sentBytes, totalBytes) =>
          setOutboxUploadProgress(id, { ...progress, sentBytes, totalBytes }),
      });
      if (!response.file) throw new Error(response.error ?? "Photo upload failed");
      const ref: ImageUploadRef = {
        id: response.file.id,
        fileName: response.file.fileName,
        mimeType: response.file.mimeType,
      };
      refs.push(ref);
      const latest = getOutboxRecord(id);
      if (latest) {
        await updateOutboxRecord(id, {
          uploadedImages: { ...latest.uploadedImages, [image.id]: ref },
        });
      }
    }
    return { images: [], imageUploads: refs };
  }

  private async handleSendError(record: OutboxRecord, error: unknown): Promise<void> {
    const id = record.clientMessageId;
    const current = getOutboxRecord(id);
    if (!current) return;
    const message = error instanceof Error ? error.message : String(error);
    const kind = classifyOutboxSendError(error);
    if (kind === "cancelled") {
      await removeOutboxRecord(id);
      return;
    }
    if (current.state === "cancelling") return;
    if (kind === "transport") {
      await updateOutboxRecord(id, {
        lastError: message,
        nextAttemptAt: this.now() + outboxBackoffMs(current.attempts, this.random),
      });
      return;
    }
    await updateOutboxRecord(id, {
      state: kind === "unknown" ? "unknown" : "failed",
      lastError: error instanceof InlineImagesTooLargeError ? INLINE_TOO_LARGE_MESSAGE : message,
    });
  }

  private async cancel(client: OutboxSendClient, record: OutboxRecord): Promise<void> {
    const id = record.clientMessageId;
    if (!client.cancelAgentMessage) {
      // Old daemon: no cancel. The bubble is hidden; the agent may still get it.
      await removeOutboxRecord(id);
      return;
    }
    this.cancelsInFlight.add(id);
    try {
      const response = await client.cancelAgentMessage(record.agentId, id);
      if (response.result === "too_late") {
        await updateOutboxRecord(id, { state: "taken", deletedTooLate: true, nextAttemptAt: 0 });
      } else {
        await removeOutboxRecord(id);
      }
    } catch (error) {
      if (classifyOutboxSendError(error) === "transport") {
        await updateOutboxRecord(id, {
          lastError: error instanceof Error ? error.message : String(error),
          nextAttemptAt: this.now() + outboxBackoffMs(record.attempts + 1, this.random),
        });
      } else {
        await removeOutboxRecord(id);
      }
    } finally {
      this.cancelsInFlight.delete(id);
      this.kick();
    }
  }

  /**
   * Deletes a pending message. Unsent ones go at once; ones the daemon has or may have are
   * hidden and cancelled through the daemon (or just hidden on a daemon without cancel).
   */
  async delete(clientMessageId: string): Promise<void> {
    const record = getOutboxRecord(clientMessageId);
    if (!record || record.state === "taken") return;
    if (record.plugin) {
      // Plugins have no cancel: hidden here; a send already on the wire may still land.
      await removeOutboxRecord(clientMessageId);
      return;
    }
    const unsent =
      record.state === "outbox" && !record.everOnWire && !this.inFlight.has(clientMessageId);
    const settled = record.state === "failed";
    if (unsent || settled || !this.host.features(record.serverId).agentMessageQueue) {
      await removeOutboxRecord(clientMessageId);
      return;
    }
    await updateOutboxRecord(clientMessageId, { state: "cancelling", nextAttemptAt: 0 });
  }

  /**
   * Hand the text back to the composer, then delete. The text goes back first: if it cannot,
   * this throws and the message stays (an Edit must never lose what the user wrote).
   */
  async edit(clientMessageId: string): Promise<void> {
    const record = getOutboxRecord(clientMessageId);
    if (!record || record.state === "taken" || record.state === "cancelling") return;
    await this.restoreForEdit(record);
    await this.delete(clientMessageId);
  }

  /** Send a failed or unknown message again, under a new ID. */
  async resend(clientMessageId: string): Promise<void> {
    const record = getOutboxRecord(clientMessageId);
    if (!record || (record.state !== "failed" && record.state !== "unknown")) return;
    await removeOutboxRecord(clientMessageId);
    await addOutboxRecord({
      serverId: record.serverId,
      agentId: record.agentId,
      clientMessageId: generateMessageId(),
      text: record.text,
      images: record.images,
      attachments: record.attachments,
      composerAttachments: record.composerAttachments,
      activeTurnBehavior: record.activeTurnBehavior,
      ...(record.dictated ? { dictated: true } : {}),
      ...(record.plugin ? { plugin: record.plugin } : {}),
      createdAt: record.createdAt,
    });
  }

  /** Steer a queued message into the running turn now. */
  async force(serverId: string, agentId: string, clientMessageId: string): Promise<void> {
    const record = getOutboxRecord(clientMessageId);
    if (record && record.state === "outbox" && !record.everOnWire) {
      // Not sent yet: just send it as a steer.
      await updateOutboxRecord(clientMessageId, { activeTurnBehavior: "steer" });
      return;
    }
    const client = this.host.getClient(serverId);
    if (!client?.forceQueuedAgentMessage) return;
    const response = await client.forceQueuedAgentMessage(agentId, clientMessageId);
    if (response.result === "failed") throw new Error(response.error ?? "Could not send now");
    if (record) await updateOutboxRecord(clientMessageId, { nextAttemptAt: 0 });
  }

  /** Delete a message another device queued (it is only in the daemon queue). */
  async cancelRemote(serverId: string, agentId: string, clientMessageId: string): Promise<void> {
    const client = this.host.getClient(serverId);
    if (!client?.cancelAgentMessage) return;
    const response = await client.cancelAgentMessage(agentId, clientMessageId);
    if (response.result === "failed") throw new Error(response.error ?? "Could not delete");
  }
}

let activeSender: OutboxSender | null = null;

export function installOutboxSender(host: OutboxSenderHost): OutboxSender {
  activeSender?.dispose();
  activeSender = new OutboxSender(host);
  activeSender.kick();
  return activeSender;
}

export function getOutboxSender(): OutboxSender | null {
  return activeSender;
}

export interface EnqueueOutboxMessageInput {
  serverId: string;
  agentId: string;
  text: string;
  images: AttachmentMetadata[];
  attachments: AgentAttachment[];
  composerAttachments: OutboxRecord["composerAttachments"];
  activeTurnBehavior: ActiveTurnBehavior;
  dictated?: boolean;
}

/** Saves the message to the outbox (resolves once on disk) and wakes the sender. */
export async function enqueueOutboxMessage(
  input: EnqueueOutboxMessageInput,
): Promise<OutboxRecord> {
  const record = await addOutboxRecord({
    ...input,
    clientMessageId: generateMessageId(),
    createdAt: Date.now(),
  });
  activeSender?.kick();
  return record;
}

export interface EnqueuePluginOutboxMessageInput {
  serverId: string;
  pluginId: string;
  /** The plugin composer, e.g. `group:<id>`. Messages for one key go in order. */
  key: string;
  method: string;
  input: Record<string, unknown>;
  /** What the user wrote, for the pending bubble. */
  text: string;
  dictated?: boolean;
}

/** Saves a plugin message (resolves once on disk) and wakes the sender. */
export async function enqueuePluginOutboxMessage(
  input: EnqueuePluginOutboxMessageInput,
): Promise<OutboxRecord> {
  const record = await addOutboxRecord({
    serverId: input.serverId,
    agentId: pluginOutboxTarget(input.pluginId, input.key),
    clientMessageId: generateMessageId(),
    text: input.text,
    images: [],
    attachments: [],
    composerAttachments: [],
    activeTurnBehavior: "queue",
    ...(input.dictated ? { dictated: true } : {}),
    plugin: { pluginId: input.pluginId, method: input.method, input: input.input },
    createdAt: Date.now(),
  });
  activeSender?.kick();
  return record;
}

/** The plugin's view shows the message: forget the outbox copy. */
export function settlePluginOutboxRecord(clientMessageId: string): Promise<void> {
  const record = getOutboxRecord(clientMessageId);
  if (!record?.plugin) return Promise.resolve();
  return removeOutboxRecord(clientMessageId);
}
