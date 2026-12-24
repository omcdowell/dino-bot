import { uploadAcksEnabled } from "./file-upload/index.js";
import os from "node:os";
import { stat } from "node:fs/promises";
import type { CreationSnapshot, SudoRequest } from "@getpaseo/protocol/messages";
import { CreationService } from "./creation/index.js";
import { MessageReceipts } from "./message-receipts/index.js";
import { getDaemonDisplayInfo } from "./display-version.js";
import {
  COMPRESSED_JSON_MIN_BYTES,
  CheckedJsonFrameDecoder,
  CheckedJsonOpcode,
  CompressionResetOpcode,
  decodeCompressionReset,
  isCheckedJsonFrame,
} from "@getpaseo/protocol/binary-frames/compressed-json";
import {
  CheckedJsonFrameCompressor,
  JsonFrameCompressor,
  ZstdJsonFrameCompressor,
  zstdFramesAvailable,
} from "@getpaseo/protocol/binary-frames/compressed-json-node";
import { OrderedFrameSender } from "./ordered-frame-sender.js";
import { PrioritySendQueue } from "./priority-send-queue.js";
import { agentDomain, decideLane, NOTIFIED_PUSH_PREFIX } from "./lane-policy.js";
import {
  AgentMessageQueue,
  isAgentBusyForQueue,
  type QueuedAgentMessage,
} from "./agent-queue/index.js";
import { sendPromptToAgent, waitForAgentRunStartWithTimeout } from "./agent/agent-prompt.js";
import { buildAgentPrompt } from "./agent/prompt-attachments.js";
import { WebSocket, WebSocketServer } from "ws";
import type { IncomingMessage, Server as HTTPServer } from "http";
import { join } from "path";
import { getHostName } from "./host-name.js";
import { createHash, randomUUID } from "node:crypto";
import { monitorEventLoopDelay } from "node:perf_hooks";
import type { AgentManager, AgentMetricsSnapshot, ManagedAgent } from "./agent/agent-manager.js";
import { resolveAgentSenderName } from "./agent-sender-name.js";
import type { AgentStorage } from "./agent/agent-storage.js";
import type { DownloadTokenStore } from "./file-download/token-store.js";
import type { TerminalManager } from "../terminal/terminal-manager.js";
import type pino from "pino";
import type { ProjectRegistry, WorkspaceRegistry } from "./workspace-registry.js";
import type { ProjectUpdate } from "./workspace-reconciliation-service.js";
import type { ScheduleService } from "./schedule/service.js";
import type { CheckoutDiffManager, CheckoutDiffMetrics } from "./checkout-diff-manager.js";
import type { DaemonConfigStore, MutableDaemonConfig } from "./daemon-config-store.js";
import {
  type ServerInfoStatusPayload,
  type ScriptStatusUpdateMessage,
  type SessionOutboundMessage,
  type WorkspaceSetupSnapshot,
  type WSHelloMessage,
  type WSInboundMessage,
  WSInboundMessageSchema,
  WSSessionInboundSchema,
  type ServerCapabilityState,
  type ServerCapabilities,
  type WSOutboundMessage,
  wrapSessionMessage,
} from "./messages.js";
import { asUint8Array, decodeBinaryFrame } from "@getpaseo/protocol/binary-frames/index";
import type { TerminalActivity } from "@getpaseo/protocol/terminal-activity";
import type { HostnamesConfig } from "./hostnames.js";
import { isHostnameAllowed } from "./hostnames.js";
import {
  Session,
  type SessionLifecycleIntent,
  type SessionOptions,
  type SessionRuntimeMetrics,
} from "./session.js";
import type { HubRelationshipManagement } from "./hub/relationship-controller.js";
import { WorkspaceSetupRuntime } from "./workspace-setup-runtime.js";
import type { HubExecutionAgents } from "./hub/daemon-executions.js";
import type { AgentProvider } from "./agent/agent-sdk-types.js";
import { ProviderSnapshotManager } from "./agent/provider-snapshot-manager.js";
import { attachMutableProviderConfigOwner } from "./agent/mutable-provider-config-owner.js";
import type {
  WorkspaceGitRuntimeSnapshot,
  WorkspaceGitService,
  WorkspaceGitServiceMetrics,
} from "./workspace-git-service.js";
import type { GitCommandRuntimeMetricsSnapshot } from "../utils/git-command-runtime-metrics.js";
import { snapshotGitCommandRuntimeMetrics } from "../utils/run-git-command.js";
import { createPluginClientId, isPluginClientId } from "./plugins/plugin-session-identity.js";
import type { WorkspaceAutoName } from "./workspace-auto-name.js";
import { deriveProjectSlug } from "./workspace-git-metadata.js";
import { Notifier } from "./notifier/notifier.js";
import {
  createPushNotifications,
  type PushNotifications,
  type PushNotificationSender,
} from "./push/index.js";
import type { ScriptHealthState } from "./script-health-monitor.js";
import type { ServiceProxySubsystem } from "./service-proxy.js";
import type { WorkspaceScriptRuntimeStore } from "./workspace-script-runtime-store.js";
import type { SpeechReadinessSnapshot, SpeechService } from "./speech/speech-runtime.js";
import type { VoiceCallerContext, VoiceSpeakHandler } from "./voice-types.js";
import {
  computeNotificationPlan,
  isPushEligibleAttentionReason,
  type ClientPresenceState,
} from "./agent-attention-policy.js";
import {
  buildAgentAttentionNotificationPayload,
  findLatestPermissionRequest,
} from "@getpaseo/protocol/agent-attention-notification";
import { createGitHubService } from "../services/github-service.js";
import type { ForgeService } from "../services/forge-service.js";
import {
  extractHttpBearerToken,
  extractWsBearerProtocol,
  extractWsBearerToken,
  isBearerTokenValidAsync,
  type DaemonAuthConfig,
} from "./auth.js";
import { type AdmissionMethod, resolveSessionAdmission } from "./session-admission-auth.js";
import { SudoApprovals } from "./sudo/sudo-approvals.js";
import { classifySudoChannel, NO_SUDO_CHANNEL, type SudoChannel } from "./sudo/sudo-channel.js";
import {
  createSudoAskerChecker,
  type SudoAskerChecker,
  type SudoAskerConnection,
} from "./sudo/sudo-asker.js";
import {
  WebSocketRuntimeMetricsWindow,
  type WebSocketRuntimeCounters,
  type WebSocketRuntimeDiagnosticSnapshot,
} from "./websocket/runtime-metrics.js";
import {
  TRAFFIC_COUNTS_FILE,
  TRAFFIC_COUNTS_FLUSH_MS,
  TrafficCounts,
} from "./websocket/traffic-counts.js";
import { getProcessMemoryDiagnostics, getProcessUptimeSeconds } from "./process-diagnostics.js";
import {
  CLIENT_SHUTDOWN_RPC_REASON,
  normalizeClientRestartRpcReason,
} from "./lifecycle-reasons.js";
import { CLIENT_CAPS, decodeCompactCapabilities } from "@getpaseo/protocol/client-capabilities";
import {
  REVOKED_DEVICES_FILE_NAME,
  SESSION_TOKEN_FILE_NAME,
  SessionTokenStore,
  type SessionTokenBinding,
} from "./session-tokens.js";
import { PairingTicketVerifier } from "./pairing-tickets.js";
import { secretFilePath } from "./secret-files.js";

import {
  readUpgradeCarrier,
  UPGRADE_CARRIER_ACCEPTED_SUBPROTOCOL,
  type KeyPair,
  type SecurityMode,
} from "@getpaseo/relay/e2ee";
import { DIRECT_E2EE_SUBPROTOCOL } from "@getpaseo/protocol/daemon-endpoints";
import { admitSecuredRelaySocket } from "./websocket/secure-relay-ingress.js";
import {
  DIRECT_E2EE_REQUIRED_MESSAGE,
  isLoopbackAddress,
  isSameMachineRequest,
  type DirectE2eePolicy,
} from "./direct-e2ee.js";
import type { BrowserToolsBroker } from "./browser-tools/broker.js";
import type { DaemonRuntimeConfig } from "./session/daemon/daemon-session.js";
import { DirectorySyncService } from "./directory-sync/index.js";
import {
  COMPACT_V2_FEATURES_HASH_CAP,
  encodeCompactV2,
  type CompactV2SocketState,
} from "@getpaseo/protocol/compact-v2";
import { OWNER_PERMISSIONS, type DaemonPermission } from "./authorization/index.js";
import type { WorkspaceLabelService } from "./workspace-labels/index.js";
import { MAX_WS_FRAME_BYTES } from "@getpaseo/protocol/ws-frame-limit";
import { checkOutboundContract } from "./outbound-contract.js";
import {
  APPLICATION_SOCKET_LEASE_CHECK_INTERVAL_MS,
  ApplicationSocketLease,
  MAX_PHYSICAL_SOCKET_BUFFERED_BYTES,
  onInboundBytes,
  outboundFrameByteLength,
  physicalSocketHasCapacity,
  sendBoundedPhysicalFrame,
  sendBoundedPhysicalFrameAndWait,
} from "./websocket/physical-socket.js";

const WS_CLOSE_DAEMON_AUTH_FAILED = 4401;

/** compact_v2 A1: 64-bit hash of the server_info feature map (memoized on its JSON text). */
let lastFeaturesHash: { json: string; hash: string } | null = null;
function hashServerFeatures(features: unknown): string {
  const json = JSON.stringify(features);
  if (lastFeaturesHash?.json !== json)
    lastFeaturesHash = { json, hash: createHash("sha256").update(json).digest("hex").slice(0, 16) };
  return lastFeaturesHash.hash;
}
/** A plaintext socket from another machine while PASEO_DIRECT_E2EE=required. */
const WS_CLOSE_DIRECT_E2EE_REQUIRED = 4426;
const DIRECT_E2EE_REQUIRED_REASON = DIRECT_E2EE_REQUIRED_MESSAGE;

/** The upgrade carries a password (Authorization or paseo.bearer.* subprotocol): an old app's way. */
function hasUpgradeCredential(request: IncomingMessage): boolean {
  const protocol = extractWsBearerProtocol(request.headers["sec-websocket-protocol"]);
  return (
    extractHttpBearerToken(request.headers.authorization) !== null ||
    extractWsBearerToken(protocol) !== null
  );
}

export interface ExternalSocketMetadata {
  transport: "relay" | "hub";
  externalSessionKey?: string;
  relayConnectionId?: string;
  /** Negotiated endpoint security for relay-carried sockets. */
  securityMode?: SecurityMode;
  hubDaemonId?: string;
}

export interface SessionAdmission {
  principalId: string;
  permissions: readonly DaemonPermission[];
  hubExecutionAgents?: HubExecutionAgents;
}

interface PendingConnection {
  connectionLogger: pino.Logger;
  helloTimeout: ReturnType<typeof setTimeout> | null;
  identity: WebSocketConnectionIdentity;
  admission: SessionAdmission | null;
  authenticating: boolean;
  /** The hello proved the password (or a token due for renewal): send a fresh session token. */
  issueSessionToken?: boolean;
  /** ...as a long-lived device token (client capability device_tokens). */
  issueDeviceToken?: boolean;
}

interface WebSocketConnectionIdentity {
  connectionId: string;
  transport: "direct" | "relay" | "hub";
  peer: "loopback" | "local_ipc" | "external";
  browserOrigin: boolean;
  host?: string;
  origin?: string;
  userAgent?: string;
  remoteAddress?: string;
  relayConnectionId?: string;
  securityMode?: SecurityMode;
  hubDaemonId?: string;
  clientId?: string;
  sessionId?: string;
  appVersion?: string;
}

interface WebSocketServerConfig {
  allowedOrigins?: Set<string>;
  hostnames?: HostnamesConfig;
  getAllowedOrigins?: () => Set<string>;
  getHostnames?: () => HostnamesConfig | undefined;
  daemonStatusRpc?: boolean;
  relayConfig?: boolean;
  startPaused?: boolean;
  /**
   * The daemon key pairing hands out. With it, direct sockets that offer
   * DIRECT_E2EE_SUBPROTOCOL run the same end-to-end encrypted channel as the relay.
   */
  daemonKeyPair?: KeyPair;
  /** "required": refuse plaintext WebSocket clients that are not on this machine. */
  directE2ee?: DirectE2eePolicy;
  /**
   * false (PASEO_TRUST_LOOPBACK=false): with "required", a plaintext TCP client from this machine
   * must prove it with the local credential in its hello (behind a userspace tailscaled, the
   * phone also connects from 127.0.0.1). Default true.
   */
  trustLoopback?: boolean;
  /** Sudo approval (sudo/): false when PASEO_SUDO_APPROVAL is off. Default true. */
  sudoApproval?: boolean;
  /** Who may ask (sudo/sudo-asker.ts). Tests swap it; the default reads /proc. */
  sudoAskerCheck?: SudoAskerChecker;
}

type WebSocketRuntimeMetrics = SessionRuntimeMetrics & CheckoutDiffMetrics;
interface GitRuntimeMetrics {
  commands: GitCommandRuntimeMetricsSnapshot;
  workspaceService: WorkspaceGitServiceMetrics;
}
type WebSocketRuntimeDiagnosticPayload = WebSocketRuntimeDiagnosticSnapshot<
  WebSocketRuntimeMetrics,
  AgentMetricsSnapshot,
  GitRuntimeMetrics
>;
type WebSocketRuntimeMetricsLogPayload = Omit<WebSocketRuntimeDiagnosticPayload, "collectedAt">;

type TerminalAttentionReason = "finished" | "needs_input";

function resolveTerminalAttentionReason(input: {
  attentionReason?: TerminalActivity["attentionReason"];
  previousState: "working" | "idle" | "attention" | null;
  state: "working" | "idle" | "attention" | null;
}): TerminalAttentionReason | null {
  if (input.attentionReason === "finished") return "finished";
  if (input.attentionReason === "needs_input") return "needs_input";
  if (input.state === "attention") return "needs_input";
  if (input.previousState === "working" && input.state === "idle") return "finished";
  return null;
}

function terminalAttentionTitle(reason: TerminalAttentionReason): string {
  return reason === "needs_input" ? "Terminal needs input" : "Terminal finished";
}

function createFallbackWorkspaceGitSnapshot(cwd: string): WorkspaceGitRuntimeSnapshot {
  return {
    cwd,
    git: {
      isGit: false,
      repoRoot: null,
      mainRepoRoot: null,
      currentBranch: null,
      remoteUrl: null,
      isPaseoOwnedWorktree: false,
      isDirty: null,
      baseRef: null,
      aheadBehind: null,
      upstreamRef: null,
      aheadOfOrigin: null,
      behindOfOrigin: null,
      hasRemote: false,
      diffStat: null,
    },
    forge: {
      featuresEnabled: false,
      authState: "no_remote",
      pullRequest: null,
      error: null,
    },
  };
}

function createFallbackWorkspaceGitService(): WorkspaceGitService {
  return {
    registerWorkspace: () => ({
      unsubscribe: () => {},
    }),
    onSnapshotUpdated: () => ({
      unsubscribe: () => {},
    }),
    peekSnapshot: () => null,
    getCheckout: async (cwd: string) => ({
      cwd,
      isGit: false,
      currentBranch: null,
      remoteUrl: null,
      worktreeRoot: null,
      isPaseoOwnedWorktree: false,
      mainRepoRoot: null,
    }),
    getSnapshot: async (cwd: string) => createFallbackWorkspaceGitSnapshot(cwd),
    resolveForge: async () => null,
    getCheckoutDiff: async () => ({ diff: "" }),
    validateBranchRef: async () => ({ kind: "not-found" }),
    hasLocalBranch: async () => false,
    suggestBranchesForCwd: async () => [],
    listStashes: async () => [],
    listWorktrees: async () => [],
    getProjectSlug: async (cwd: string) => {
      const snapshot = createFallbackWorkspaceGitSnapshot(cwd);
      return deriveProjectSlug(cwd, snapshot.git.isGit ? snapshot.git.remoteUrl : null);
    },
    resolveRepoRoot: async (cwd: string) => cwd,
    resolveDefaultBranch: async () => "main",
    resolveRepoRemoteUrl: async () => null,
    refresh: async () => {},
    requestWorkingTreeWatch: async () => ({
      repoRoot: null,
      unsubscribe: () => {},
    }),
    scheduleRefreshForCwd: () => {},
    onWorkspaceStateMayHaveChanged: () => {},
    invalidateForge: () => {},
    getMetrics: () => ({
      workspaceTargetCount: 0,
      workspaceListenerCount: 0,
      repositoryTargetCount: 0,
      repositoryWorkspaceLinkCount: 0,
      workingTreeWatchTargetCount: 0,
      workingTreeWatchListenerCount: 0,
      workspaceObservationSetupInFlightCount: 0,
      workingTreeWatchSetupInFlightCount: 0,
      workspaceRefreshInFlightCount: 0,
      workspaceRefreshQueuedCount: 0,
      workspaceRefreshAdmissionActiveCount: 0,
      workspaceRefreshAdmissionPendingCount: 0,
      workspaceObservationSetupAdmissionActiveCount: 0,
      workspaceObservationSetupAdmissionPendingCount: 0,
      fetchInFlightCount: 0,
      snapshotUpdatedListenerCount: 0,
      watcherErrorCallbackCount: 0,
      fileObserver: {
        activeObservationCount: 0,
        nativeHandleCount: 0,
        nativeTrackedFileCount: 0,
        pendingEventCount: 0,
        pendingReconciliationWorkCount: 0,
        pendingClassificationCount: 0,
        reconciliationInFlightCount: 0,
        reconciliationCount: 0,
        scopedReconciliationCount: 0,
        fullReconciliationCount: 0,
        reconciliationFailureCount: 0,
        observerFailureCount: 0,
        directoryLimitFailureCount: 0,
        nativeEventCount: 0,
        nativeChangeEventCount: 0,
        nativeRenameEventCount: 0,
        nativePathlessEventCount: 0,
        nativeClassificationCount: 0,
        nativeShallowScanCount: 0,
        lastReconciliationDurationMs: 0,
        maxReconciliationDurationMs: 0,
      },
    }),
    dispose: async () => {},
  };
}

function createNoopProjectRegistry(): ProjectRegistry {
  return {
    initialize: async () => {},
    existsOnDisk: async () => true,
    list: async () => [],
    get: async () => null,
    getOrCreateActiveByRoot: async (input) => ({
      projectId: "prj_noop",
      rootPath: input.rootPath,
      kind: input.kind,
      displayName: input.displayName,
      projectKey: input.projectKey ?? null,
      customName: null,
      customIconRevision: null,
      createdAt: input.timestamp,
      updatedAt: input.timestamp,
      archivedAt: null,
    }),
    upsert: async () => {},
    update: async () => null,
    archive: async () => {},
    remove: async () => {},
  };
}

function createNoopWorkspaceRegistry(): WorkspaceRegistry {
  return {
    initialize: async () => {},
    existsOnDisk: async () => true,
    list: async () => [],
    get: async () => null,
    update: async () => null,
    upsert: async () => {},
    archive: async () => {},
    remove: async () => {},
  };
}

function toServerCapabilityState(params: {
  state: SpeechReadinessSnapshot["dictation"];
  reason: string;
}): ServerCapabilityState {
  const { state, reason } = params;
  return {
    enabled: state.enabled,
    reason,
  };
}

function resolveCapabilityReason(params: {
  state: SpeechReadinessSnapshot["dictation"];
  readiness: SpeechReadinessSnapshot;
}): string {
  const { state, readiness } = params;
  if (state.available) {
    return "";
  }

  if (readiness.voiceFeature.reasonCode === "model_download_in_progress") {
    const baseMessage = readiness.voiceFeature.message.trim();
    if (baseMessage.includes("Try again in a few minutes")) {
      return baseMessage;
    }
    return `${baseMessage} Try again in a few minutes.`;
  }

  return state.message;
}

const VOICE_MODE_REMOVED_REASON = "Voice mode is no longer available. Dictation still works.";

function buildServerCapabilities(params: {
  readiness: SpeechReadinessSnapshot | null;
}): ServerCapabilities | undefined {
  const readiness = params.readiness;
  if (!readiness) {
    return undefined;
  }
  return {
    voice: {
      dictation: toServerCapabilityState({
        state: readiness.dictation,
        reason: resolveCapabilityReason({
          state: readiness.dictation,
          readiness,
        }),
      }),
      // COMPAT(voice-mode-removed): added in v0.11.3, remove after 2027-06-19 once client floor >= v0.11.3.
      // Apps released before voice mode was removed
      // require `voice.voice`; without it they drop the whole capability object and lose the
      // dictation state too. Remove once no supported app reads it.
      voice: { enabled: false, reason: VOICE_MODE_REMOVED_REASON },
    },
  };
}

function areServerCapabilitiesEqual(
  current: ServerCapabilities | undefined,
  next: ServerCapabilities | undefined,
): boolean {
  return JSON.stringify(current ?? null) === JSON.stringify(next ?? null);
}

function bufferFromWsData(data: Buffer | ArrayBuffer | Buffer[] | string): Buffer {
  if (typeof data === "string") return Buffer.from(data, "utf8");
  if (Array.isArray(data)) {
    return Buffer.concat(
      data.map((item) => (Buffer.isBuffer(item) ? item : Buffer.from(item as ArrayBuffer))),
    );
  }
  if (Buffer.isBuffer(data)) return data;
  return Buffer.from(data);
}

export interface WebSocketLike {
  readyState: number;
  bufferedAmount?: number;
  send: (
    data: string | Uint8Array | ArrayBuffer,
    callback?: (error?: Error) => void,
  ) => void | Promise<void>;
  close: (code?: number, reason?: string) => void;
  terminate?: () => void;
  on: (event: "message" | "close" | "error", listener: (...args: unknown[]) => void) => void;
  once: (event: "close" | "error", listener: (...args: unknown[]) => void) => void;
}

interface SessionConnectionBase {
  session: Session;
  principalId: string;
  sessionKey: string;
  clientId: string;
  appVersion: string | null;
  clientCapabilities: Record<string, unknown> | null;
  connectionLogger: pino.Logger;
  sockets: Set<WebSocketLike>;
}

interface ReconnectableSessionConnection extends SessionConnectionBase {
  lifecycle: "reconnectable";
  externalDisconnectCleanupTimeout: ReturnType<typeof setTimeout> | null;
}

interface PluginSessionConnection extends SessionConnectionBase {
  lifecycle: "ephemeral-plugin";
  pluginId: string;
}

type SessionConnection = ReconnectableSessionConnection | PluginSessionConnection;

interface SocketSessionOptions {
  clientId: string;
  appVersion: string | null;
  clientCapabilities: Record<string, unknown> | null;
  permissions: readonly DaemonPermission[];
  connectionLogger: pino.Logger;
  onMessage: (message: SessionOutboundMessage) => void;
  onMessageToSource?: (source: object, message: SessionOutboundMessage) => void;
  onBinaryMessage?: (frame: Uint8Array) => void;
  onBinaryMessageToSource?: (source: object, frame: Uint8Array) => Promise<void>;
  getTransportBufferedAmount?: (source?: object) => number | null;
  onLifecycleIntent?: (intent: SessionLifecycleIntent) => void;
  hubExecutionAgents?: HubExecutionAgents;
  hubRelationships?: HubRelationshipManagement;
}

interface ClosePhysicalSocketParams {
  ws: WebSocketLike;
  logMessage: string;
  logFields?: Record<string, unknown>;
}

const SLOW_REQUEST_THRESHOLD_MS = 500;
/** G8: a binary frame flushes queued JSON through this lane only (its stream's replies sit in 0–1). */
const BINARY_ORDER_LANE = 1;
const EXTERNAL_SESSION_DISCONNECT_GRACE_MS = 90_000;
const HELLO_TIMEOUT_MS = 15_000;
const WS_CLOSE_HELLO_TIMEOUT = 4001;
const WS_CLOSE_INVALID_HELLO = 4002;
const WS_CLOSE_INCOMPATIBLE_PROTOCOL = 4003;
const WS_CLOSE_SERVER_SHUTDOWN = 1001;
const WS_PROTOCOL_VERSION = 1;
const WS_RUNTIME_METRICS_FLUSH_MS = 30_000;
// The delay monitor wakes the loop once per interval: at 10 ms that was half the idle daemon's
// CPU. Stalls that matter are tens of milliseconds or more and still show at 50 ms.
const EVENT_LOOP_DELAY_RESOLUTION_MS = 50;
const PONG_MESSAGE: WSOutboundMessage = { type: "pong" };
const PONG_FRAME = JSON.stringify(PONG_MESSAGE);
const OWNER_SESSION_ADMISSION: SessionAdmission = {
  principalId: "owner",
  permissions: OWNER_PERMISSIONS,
};

export class MissingDaemonVersionError extends Error {
  constructor() {
    super("VoiceAssistantWebSocketServer requires a non-empty daemonVersion.");
    this.name = "MissingDaemonVersionError";
  }
}

interface RequiredWebSocketServices {
  scheduleService: ScheduleService;
  checkoutDiffManager: CheckoutDiffManager;
}

function requireWebSocketServices(params: {
  scheduleService?: ScheduleService;
  checkoutDiffManager?: CheckoutDiffManager;
}): RequiredWebSocketServices {
  const { scheduleService, checkoutDiffManager } = params;
  if (!scheduleService) {
    throw new Error("VoiceAssistantWebSocketServer requires a schedule service.");
  }
  if (!checkoutDiffManager) {
    throw new Error("VoiceAssistantWebSocketServer requires a checkout diff manager.");
  }
  return { scheduleService, checkoutDiffManager };
}

/**
 * WebSocket server that only accepts sockets + parses/forwards messages to the session layer.
 */
export class VoiceAssistantWebSocketServer {
  private readonly logger: pino.Logger;
  private readonly wss: WebSocketServer;
  private readonly pendingConnections: Map<WebSocketLike, PendingConnection> = new Map();
  private readonly sessions: Map<WebSocketLike, SessionConnection> = new Map();
  private readonly socketIdentities: Map<WebSocketLike, WebSocketConnectionIdentity> = new Map();
  private readonly externalSessionsByKey: Map<string, ReconnectableSessionConnection> = new Map();
  private readonly pluginSocketIds = new WeakMap<WebSocketLike, string>();
  private readonly pluginSocketCleanup = new WeakMap<WebSocketLike, () => void>();
  private readonly serverId: string;
  private readonly daemonVersion: string;
  private readonly daemonRuntimeConfig: DaemonRuntimeConfig | undefined;
  private readonly agentManager: AgentManager;
  private readonly agentStorage: AgentStorage;
  private readonly messageReceipts: MessageReceipts;
  private readonly agentQueue: AgentMessageQueue;
  /** Per-socket DEFLATE streams for clients that accept compressed JSON frames. */
  private readonly frameCompressors = new WeakMap<
    WebSocketLike,
    JsonFrameCompressor | CheckedJsonFrameCompressor | ZstdJsonFrameCompressor
  >();
  /** zstd sockets: compression is asynchronous, so every frame to them goes out through this, in order. */
  private readonly orderedSenders = new WeakMap<WebSocketLike, OrderedFrameSender>();
  /** priority_sync sockets (PS2): JSON messages wait here in priority lanes before compression. */
  private readonly priorityQueues = new WeakMap<WebSocketLike, PrioritySendQueue>();
  /** compact_v2 (CV1): sockets that get the compact wire encoding, with their per-socket state. */
  private readonly compactV2Sockets = new WeakMap<WebSocketLike, CompactV2SocketState>();
  /** priority_sync: the open chat last used for lanes on this socket (to promote on change). */
  private readonly laneFocus = new WeakMap<WebSocketLike, string | null>();
  /** priority_sync: the chat of this socket's latest tail/after page, used when it sends no focus. */
  private readonly inferredFocus = new WeakMap<WebSocketLike, string>();
  /** priority_sync: agents whose current turn already sent its first text on this socket. */
  private readonly turnTextSent = new WeakMap<WebSocketLike, Set<string>>();
  /** checkedUplink: the client's checked JSON frames (0x21), one decoder per socket. */
  private readonly uplinkDecoders = new WeakMap<WebSocketLike, CheckedJsonFrameDecoder>();
  private unsubscribeAgentQueue: (() => void) | null = null;
  private readonly creationService: CreationService;
  private readonly projectRegistry: ProjectRegistry;
  private readonly workspaceRegistry: WorkspaceRegistry;
  private readonly workspaceLabelService: WorkspaceLabelService | null;
  private readonly scheduleService: ScheduleService;
  private readonly checkoutDiffManager: CheckoutDiffManager;
  private readonly github: ForgeService;
  private readonly workspaceGitService: WorkspaceGitService;
  private readonly workspaceAutoName: WorkspaceAutoName;
  private readonly downloadTokenStore: DownloadTokenStore;
  private readonly paseoHome: string;
  private readonly passwordHash: string | undefined;
  /**
   * Per-device session tokens. Kept in PASEO_HOME/session-tokens.json so a restart or an update
   * keeps paired devices signed in (RU1); a password change still invalidates them all.
   */
  private readonly sessionTokens: SessionTokenStore;
  /** One-use pairing tickets from the pairing QR (QR2). */
  private readonly pairingTickets: PairingTicketVerifier;
  /** Sockets admitted by a password in the upgrade headers (COMPAT(headerAuth)). */
  private readonly passwordHeaderSockets = new WeakSet<WebSocketLike>();
  /**
   * Plaintext loopback sockets under PASEO_TRUST_LOOPBACK=false: admitted only by a hello with
   * the local credential, anything else is refused with 4426.
   */
  private readonly localCredentialOnlySockets = new WeakSet<WebSocketLike>();
  /** Direct sockets that run the encrypted channel, with the mode they negotiated. */
  private readonly directSocketSecurityModes = new WeakMap<WebSocketLike, SecurityMode>();
  /** How each socket's hello was admitted (sudo approval decides who may ask and who may answer). */
  private readonly socketAdmissionMethods = new WeakMap<WebSocketLike, AdmissionMethod>();
  /** Open sudo requests; in memory only (sudo/sudo-approvals.ts). */
  private readonly sudoApprovals: SudoApprovals;
  private readonly sudoAskerCheck: SudoAskerChecker;
  /** Each TCP socket's ports, for finding the process behind a sudo ask. */
  private readonly socketTcpPorts = new WeakMap<WebSocketLike, SudoAskerConnection>();
  private readonly credentialSource: DaemonAuthConfig | undefined;
  private readonly worktreesRoot: string | undefined;
  private readonly daemonConfigStore: DaemonConfigStore;
  private readonly pushNotifications: PushNotifications;
  private readonly pushNotificationSender: PushNotificationSender;
  /** The daemon's one notifier (notifier/notifier.ts); plugins reach it through the plugin host. */
  readonly notifier: Notifier;
  private readonly mcpBaseUrl: string | null;
  private speech!: SpeechService | null;
  private terminalManager!: TerminalManager | null;
  private serviceProxy!: ServiceProxySubsystem | null;
  private scriptRuntimeStore!: WorkspaceScriptRuntimeStore | null;
  private getDaemonTcpPort!: (() => number | null) | null;
  private getDaemonTcpHost!: (() => string | null) | null;
  private serviceProxyPublicBaseUrl!: string | null;
  private resolveScriptHealth!: ((hostname: string) => ScriptHealthState | null) | null;
  private dictation!: {
    finalTimeoutMs?: number;
  } | null;
  private readonly workspaceSetupSnapshots = new Map<string, WorkspaceSetupSnapshot>();
  private readonly workspaceSetupRuntime: WorkspaceSetupRuntime;
  private readonly providerSnapshotManager: ProviderSnapshotManager;
  private onLifecycleIntent!: ((intent: SessionLifecycleIntent) => void) | null;
  private onBranchChanged!:
    | ((workspaceId: string, oldBranch: string | null, newBranch: string | null) => void)
    | null;
  private serverCapabilities: ServerCapabilities | undefined;
  private readonly trafficCounts: TrafficCounts;
  private readonly runtimeMetrics: WebSocketRuntimeMetricsWindow;
  private trafficCountsInterval: ReturnType<typeof setInterval> | null = null;
  private lastRuntimeMetricsSnapshot: WebSocketRuntimeDiagnosticPayload | null = null;
  private runtimeMetricsInterval: ReturnType<typeof setInterval> | null = null;
  private applicationSocketLeaseInterval: ReturnType<typeof setInterval> | null = null;
  private readonly applicationSocketLease = new ApplicationSocketLease<WebSocketLike>();
  private eventLoopDelayMonitor: ReturnType<typeof monitorEventLoopDelay> | null = null;
  private unsubscribeSpeechReadiness: (() => void) | null = null;
  private unsubscribeDaemonConfigChange: (() => void) | null = null;
  private unsubscribeTerminalActivity: (() => void) | null = null;
  private readonly browserToolsBroker: BrowserToolsBroker | null;
  private readonly hubRelationships: HubRelationshipManagement | null;
  private connectionLifecycle: "starting" | "accepting" | "stopping" = "accepting";
  private readonly advertiseDaemonStatusRpc: boolean;
  private readonly advertiseRelayConfig: boolean;
  private readonly directorySync = new DirectorySyncService();
  private readonly pluginRuntime: SessionOptions["pluginRuntime"];
  private readonly orchestrationSkills: SessionOptions["orchestrationSkills"];

  private async validateCompletedCreation(snapshot: CreationSnapshot): Promise<void> {
    if (snapshot.workspace && snapshot.kind === "workspace") {
      const workspace = await this.workspaceRegistry.get(snapshot.workspace.id);
      if (!workspace) throw new Error("Previously created workspace no longer exists");
      const directory = await stat(workspace.cwd).catch(() => null);
      if (!directory?.isDirectory())
        throw Object.assign(new Error(`Directory not found: ${workspace.cwd}`), {
          code: "directory_not_found",
        });
    }
    if (
      snapshot.agentId &&
      !this.agentManager.getAgent(snapshot.agentId) &&
      !(await this.agentStorage.get(snapshot.agentId))
    ) {
      throw new Error("Previously created agent no longer exists");
    }
  }

  constructor(
    server: HTTPServer,
    logger: pino.Logger,
    serverId: string,
    agentManager: AgentManager,
    agentStorage: AgentStorage,
    downloadTokenStore: DownloadTokenStore,
    paseoHome: string,
    daemonConfigStore: DaemonConfigStore,
    mcpBaseUrl: string | null,
    wsConfig: WebSocketServerConfig,
    workspaceAutoName: WorkspaceAutoName,
    auth?: DaemonAuthConfig,
    speech?: SpeechService | null,
    terminalManager?: TerminalManager | null,
    dictation?: {
      finalTimeoutMs?: number;
    },
    daemonVersion?: string,
    onLifecycleIntent?: (intent: SessionLifecycleIntent) => void,
    projectRegistry?: ProjectRegistry,
    workspaceRegistry?: WorkspaceRegistry,
    scheduleService?: ScheduleService,
    checkoutDiffManager?: CheckoutDiffManager,
    serviceProxy?: ServiceProxySubsystem | null,
    scriptRuntimeStore?: WorkspaceScriptRuntimeStore | null,
    onBranchChanged?: (
      workspaceId: string,
      oldBranch: string | null,
      newBranch: string | null,
    ) => void,
    getDaemonTcpPort?: () => number | null,
    getDaemonTcpHost?: () => string | null,
    resolveScriptHealth?: (hostname: string) => ScriptHealthState | null,
    workspaceGitService?: WorkspaceGitService,
    github?: ForgeService,
    pushNotificationSender?: PushNotificationSender,
    providerSnapshotManager?: ProviderSnapshotManager,
    daemonRuntimeConfig?: DaemonRuntimeConfig,
    serviceProxyPublicBaseUrl?: string | null,
    browserToolsBroker?: BrowserToolsBroker | null,
    hubRelationships?: HubRelationshipManagement | null,
    workspaceSetupRuntime: WorkspaceSetupRuntime = new WorkspaceSetupRuntime(),
    pluginRuntime?: SessionOptions["pluginRuntime"],
    orchestrationSkills?: SessionOptions["orchestrationSkills"],
    workspaceLabelService?: WorkspaceLabelService,
  ) {
    this.logger = logger.child({ module: "websocket-server" });
    this.workspaceSetupRuntime = workspaceSetupRuntime;
    this.advertiseDaemonStatusRpc = wsConfig.daemonStatusRpc !== false;
    this.advertiseRelayConfig = wsConfig.relayConfig !== false;
    this.connectionLifecycle = wsConfig.startPaused === true ? "starting" : "accepting";
    this.serverId = serverId;
    if (typeof daemonVersion !== "string" || daemonVersion.trim().length === 0) {
      throw new MissingDaemonVersionError();
    }
    this.daemonVersion = daemonVersion.trim();
    this.credentialSource = auth;
    this.daemonRuntimeConfig = daemonRuntimeConfig;
    this.browserToolsBroker = browserToolsBroker ?? null;
    this.hubRelationships = hubRelationships ?? null;
    this.pluginRuntime = pluginRuntime;
    this.orchestrationSkills = orchestrationSkills;
    this.agentManager = agentManager;
    this.agentStorage = agentStorage;
    this.messageReceipts = new MessageReceipts(join(paseoHome, "agent-requests"));
    this.agentQueue = this.createAgentQueue(join(paseoHome, "agent-queues"));
    this.creationService = new CreationService(
      join(paseoHome, "creations"),
      this.logger.child({ module: "creation" }),
      (snapshot) => this.validateCompletedCreation(snapshot),
      join(paseoHome, "agent-requests"),
    );
    this.projectRegistry = projectRegistry ?? createNoopProjectRegistry();
    this.workspaceRegistry = workspaceRegistry ?? createNoopWorkspaceRegistry();
    this.workspaceLabelService = workspaceLabelService ?? null;
    const requiredServices = requireWebSocketServices({
      scheduleService,
      checkoutDiffManager,
    });
    this.scheduleService = requiredServices.scheduleService;
    this.checkoutDiffManager = requiredServices.checkoutDiffManager;
    this.github = github ?? createGitHubService();
    this.workspaceGitService = workspaceGitService ?? createFallbackWorkspaceGitService();
    this.workspaceAutoName = workspaceAutoName;
    this.downloadTokenStore = downloadTokenStore;
    this.paseoHome = paseoHome;
    this.trafficCounts = new TrafficCounts(join(paseoHome, TRAFFIC_COUNTS_FILE));
    this.runtimeMetrics = new WebSocketRuntimeMetricsWindow(Date.now, this.trafficCounts);
    this.passwordHash = auth?.password;
    this.sessionTokens = new SessionTokenStore({
      getPasswordHash: () => this.passwordHash,
      persistPath: secretFilePath(paseoHome, SESSION_TOKEN_FILE_NAME),
      revocationsPath: secretFilePath(paseoHome, REVOKED_DEVICES_FILE_NAME),
      onPersistError: (err, action) =>
        this.logger.warn({ err, action }, "session_tokens.persist_failed"),
    });
    this.pairingTickets = new PairingTicketVerifier({
      paseoHome,
      onPersistError: (err) => this.logger.warn({ err }, "pairing_tickets.persist_failed"),
    });
    this.worktreesRoot = daemonRuntimeConfig?.worktreesRoot;
    this.daemonConfigStore = daemonConfigStore;
    this.mcpBaseUrl = mcpBaseUrl;
    this.assignOptionalServices({
      speech,
      terminalManager,
      dictation,
      onLifecycleIntent,
      serviceProxy,
      scriptRuntimeStore,
      onBranchChanged,
      getDaemonTcpPort,
      getDaemonTcpHost,
      serviceProxyPublicBaseUrl,
      resolveScriptHealth,
    });
    if (!providerSnapshotManager) {
      throw new Error("providerSnapshotManager is required");
    }
    this.providerSnapshotManager = providerSnapshotManager;
    this.serverCapabilities = buildServerCapabilities({
      readiness: this.speech?.getReadiness() ?? null,
    });
    this.unsubscribeSpeechReadiness =
      this.speech?.onReadinessChange((snapshot) => {
        this.publishSpeechReadiness(snapshot);
      }) ?? null;
    const unsubscribeProviderConfig = attachMutableProviderConfigOwner({
      store: this.daemonConfigStore,
      providerSnapshotManager: this.providerSnapshotManager,
      updateProviderRegistry: (state) => this.agentManager.updateProviderRegistry(state),
    });
    const unsubscribeChange = this.daemonConfigStore.onChange((config) => {
      this.broadcastDaemonConfigChanged(config);
    });
    this.unsubscribeDaemonConfigChange = () => {
      unsubscribeProviderConfig();
      unsubscribeChange();
    };

    const pushLogger = this.logger.child({ module: "push" });
    this.pushNotifications = createPushNotifications({
      logger: pushLogger,
      filePath: secretFilePath(paseoHome, "push-tokens.json"),
    });
    this.pushNotificationSender = pushNotificationSender ?? this.pushNotifications;
    this.notifier = new Notifier({ logger: this.logger });
    this.sudoAskerCheck = sudoAskerCheckFor(wsConfig);
    this.sudoApprovals = new SudoApprovals({
      enabled: wsConfig.sudoApproval !== false,
      host: os.hostname(),
      onRequest: (request) => this.pushSudoRequest(request),
    });
    this.notifier.addTransport({
      id: "expo",
      // An injected sender (tests) holds its own devices: count it as one.
      devices: () =>
        this.pushNotificationSender === this.pushNotifications
          ? this.pushNotifications.activeTokenCount()
          : 1,
      deliver: async (notification) => {
        await this.pushNotificationSender.send({
          title: notification.title,
          body: notification.body,
          data: notification.data,
        });
        return this.pushNotificationSender === this.pushNotifications
          ? this.pushNotifications.activeTokenCount()
          : 1;
      },
    });

    this.agentManager.setAgentAttentionCallback((params) => {
      void this.broadcastAgentAttention(params).catch((err) => {
        this.logger.warn({ err, agentId: params.agentId }, "Failed to broadcast agent attention");
      });
    });

    this.wss = this.createWebSocketServer(server, wsConfig, auth);
    this.startAgentQueue();
    this.startRuntimeMetricsInterval();
    this.startApplicationSocketLeaseInterval();

    this.logger.info("WebSocket server initialized on /ws");
  }

  private assignOptionalServices(params: {
    speech: SpeechService | null | undefined;
    terminalManager: TerminalManager | null | undefined;
    dictation: { finalTimeoutMs?: number } | undefined;
    onLifecycleIntent: ((intent: SessionLifecycleIntent) => void) | undefined;
    serviceProxy: ServiceProxySubsystem | null | undefined;
    scriptRuntimeStore: WorkspaceScriptRuntimeStore | null | undefined;
    onBranchChanged:
      | ((workspaceId: string, oldBranch: string | null, newBranch: string | null) => void)
      | undefined;
    getDaemonTcpPort: (() => number | null) | undefined;
    getDaemonTcpHost: (() => string | null) | undefined;
    serviceProxyPublicBaseUrl: string | null | undefined;
    resolveScriptHealth: ((hostname: string) => ScriptHealthState | null) | undefined;
  }): void {
    this.speech = params.speech ?? null;
    this.terminalManager = params.terminalManager ?? null;
    if (this.terminalManager) {
      this.unsubscribeTerminalActivity = this.terminalManager.subscribeTerminalActivity((event) => {
        const reason = resolveTerminalAttentionReason({
          attentionReason: event.activity?.attentionReason,
          previousState: event.previous?.state ?? null,
          state: event.activity?.state ?? null,
        });
        if (!reason) {
          return;
        }
        void this.broadcastTerminalAttention({
          terminalId: event.terminalId,
          cwd: event.cwd,
          ...(event.workspaceId ? { workspaceId: event.workspaceId } : {}),
          terminalName: event.name,
          reason,
        }).catch((err) => {
          this.logger.warn(
            { err, terminalId: event.terminalId },
            "Failed to broadcast terminal attention",
          );
        });
      });
    }
    this.dictation = params.dictation ?? null;
    this.onLifecycleIntent = params.onLifecycleIntent ?? null;
    this.serviceProxy = params.serviceProxy ?? null;
    this.scriptRuntimeStore = params.scriptRuntimeStore ?? null;
    this.onBranchChanged = params.onBranchChanged ?? null;
    this.getDaemonTcpPort = params.getDaemonTcpPort ?? null;
    this.getDaemonTcpHost = params.getDaemonTcpHost ?? null;
    this.serviceProxyPublicBaseUrl = params.serviceProxyPublicBaseUrl ?? null;
    this.resolveScriptHealth = params.resolveScriptHealth ?? null;
  }

  /**
   * priority_sync (PS2): lanes, low-watermark sending and batch frames, only for capable clients.
   * PASEO_PRIORITY_SYNC=0 turns it off. Everyone else keeps one frame per message, in send order.
   */
  private negotiatePrioritySync(
    ws: WebSocketLike,
    capabilities: Record<string, unknown> | null | undefined,
  ): void {
    if (process.env.PASEO_PRIORITY_SYNC === "0") return;
    if (capabilities?.[CLIENT_CAPS.prioritySync] !== true) return;
    if (this.priorityQueues.has(ws)) return;
    const lowWater = Number(process.env.PASEO_PRIORITY_LOW_WATER_BYTES);
    const lingerMs = Number(process.env.PASEO_PRIORITY_LINGER_MS ?? Number.NaN);
    this.priorityQueues.set(
      ws,
      new PrioritySendQueue({
        pendingBytes: () =>
          (ws.bufferedAmount ?? 0) + (this.orderedSenders.get(ws)?.pendingBytes ?? 0),
        send: (payload) => {
          if (ws.readyState !== 1) return;
          this.sendPayloadToSocket(ws, payload, outboundFrameByteLength(payload), () => {});
        },
        ...(Number.isFinite(lowWater) && lowWater > 0 ? { lowWaterBytes: lowWater } : {}),
        ...(Number.isFinite(lingerMs) && lingerMs >= 0 ? { lingerMs } : {}),
        constrained: () => this.linkConstrained(ws),
        onOverflow: () =>
          this.closePhysicalSocket({
            ws,
            logMessage: "Closing physical WebSocket: priority send queue over its cap",
            logFields: { bufferedAmount: ws.bufferedAmount },
          }),
      }),
    );
  }

  /** R11: constrained mode (P0–P3 first) while the client says so; PASEO_CONSTRAINED_LANES=0 is off. */
  private linkConstrained(ws: WebSocketLike): boolean {
    if (process.env.PASEO_CONSTRAINED_LANES === "0") return false;
    return this.sessions.get(ws)?.session.getClientActivity(ws)?.linkConstrained === true;
  }

  private laneContextFor(
    ws: WebSocketLike,
    queue: PrioritySendQueue,
  ): { focusedAgentId: string | null } {
    const focused =
      this.sessions.get(ws)?.session.getClientActivity(ws)?.focusedAgentId ??
      this.inferredFocus.get(ws) ??
      null;
    if (this.laneFocus.get(ws) !== focused) {
      this.laneFocus.set(ws, focused);
      if (focused) queue.promote(agentDomain(focused), 1);
    }
    return { focusedAgentId: focused };
  }

  /**
   * compact_v2 (CV1): compact wire encoding (protocol/compact-v2) for capable clients.
   * PASEO_COMPACT_V2=0 turns it off. Everyone else keeps today's bytes.
   */
  private negotiateCompactV2(
    ws: WebSocketLike,
    capabilities: Record<string, unknown> | null | undefined,
  ): void {
    if (process.env.PASEO_COMPACT_V2 === "0") return;
    if (capabilities?.[CLIENT_CAPS.compactV2] !== true) {
      this.compactV2Sockets.delete(ws);
      return;
    }
    const presented = capabilities[COMPACT_V2_FEATURES_HASH_CAP];
    this.compactV2Sockets.set(ws, {
      knownFeaturesHash: typeof presented === "string" && presented.length <= 64 ? presented : null,
    });
  }

  /**
   * Compress JSON frames on this socket when the client accepts them (most useful on weak mobile
   * links). PASEO_COMPRESSED_FRAMES=0 turns it off.
   */
  private negotiateFrameCompression(
    ws: WebSocketLike,
    capabilities: Record<string, unknown> | null | undefined,
  ): void {
    if (process.env.PASEO_COMPRESSED_FRAMES === "0") return;
    if (capabilities?.[CLIENT_CAPS.checkedFrames] === true) {
      if (
        capabilities?.[CLIENT_CAPS.zstdFrames] === true &&
        process.env.PASEO_ZSTD_FRAMES !== "0" &&
        zstdFramesAvailable()
      ) {
        if (!(this.frameCompressors.get(ws) instanceof ZstdJsonFrameCompressor)) {
          this.frameCompressors.set(ws, new ZstdJsonFrameCompressor());
        }
        if (!this.orderedSenders.has(ws)) this.orderedSenders.set(ws, new OrderedFrameSender());
        return;
      }
      this.frameCompressors.set(ws, new CheckedJsonFrameCompressor());
      return;
    }
    if (capabilities?.[CLIENT_CAPS.compressedFrames] !== true) return;
    this.frameCompressors.set(ws, new JsonFrameCompressor());
  }

  /**
   * The client's history broke at a checked frame (checked_frames): start a new generation and
   * resend from the frame it is missing. When those frames are gone, close the socket so the
   * client reconnects and resyncs, as any dropped link does.
   */
  private handleCompressionReset(ws: WebSocketLike, bytes: Uint8Array, log: pino.Logger): void {
    const compressor = this.frameCompressors.get(ws);
    const request = decodeCompressionReset(bytes);
    if (
      !(
        compressor instanceof CheckedJsonFrameCompressor ||
        compressor instanceof ZstdJsonFrameCompressor
      ) ||
      !request
    ) {
      log.warn({ bytes: bytes.byteLength }, "compression_reset_unexpected");
      return;
    }
    const answer = compressor.reset(request);
    if (answer === "stale") return;
    if (!answer) {
      this.incrementRuntimeCounter("compressionResetClosed");
      this.closePhysicalSocket({
        ws,
        logMessage: "Closing socket: compression reset asks for frames no longer held",
        logFields: { seq: request.seq, generation: request.generation },
      });
      return;
    }
    this.incrementRuntimeCounter("compressionReset");
    log.warn(
      { seq: request.seq, generation: request.generation, resent: answer.frames.length },
      "compression_reset",
    );
    this.sendFrameToClient(ws, answer.ack, answer.ack.byteLength, () => {});
    for (const frame of answer.frames) {
      this.sendFrameToClient(ws, frame, frame instanceof Promise ? 0 : frame.byteLength, () => {});
    }
  }

  /**
   * checkedUplink: a client JSON frame as a checked DEFLATE frame. One that is out of sequence,
   * does not decode or fails its checksum means this socket's uplink history is broken: close the
   * socket (the client reconnects and resyncs) rather than act on a wrong message.
   */
  private decodeUplinkFrame(ws: WebSocketLike, bytes: Uint8Array, log: pino.Logger): string | null {
    if (!isCheckedJsonFrame(bytes)) return null;
    let decoder = this.uplinkDecoders.get(ws);
    if (!decoder) {
      decoder = new CheckedJsonFrameDecoder();
      this.uplinkDecoders.set(ws, decoder);
    }
    const result = decoder.decode(bytes);
    if (result.kind === "message") return result.text;
    this.incrementRuntimeCounter("uplinkFrameRejected");
    log.warn(
      { reason: result.kind === "reset" ? result.reason : "dropped", bytes: bytes.byteLength },
      "uplink_frame_rejected",
    );
    this.closePhysicalSocket({ ws, logMessage: "Closing socket: client frame did not decode" });
    return null;
  }

  private createAgentQueue(directory: string): AgentMessageQueue {
    const logger = this.logger.child({ module: "agent-queue" });
    return new AgentMessageQueue({
      directory,
      logger,
      isBusy: (agentId) => {
        const agent = this.agentManager.getAgent(agentId);
        return agent ? isAgentBusyForQueue(agent) : false;
      },
      dispatch: async (agentId, message: QueuedAgentMessage, behavior) => {
        const result = await sendPromptToAgent({
          agentManager: this.agentManager,
          agentStorage: this.agentStorage,
          agentId,
          prompt: buildAgentPrompt(
            message.text,
            message.images,
            message.attachments as Parameters<typeof buildAgentPrompt>[2],
          ),
          source: message.sourceAgentId
            ? { kind: "agent-message", agentId: message.sourceAgentId }
            : undefined,
          messageId: message.messageId,
          activeTurnBehavior: behavior,
          clearPendingPermissions: true,
          logger,
        });
        if (result.disposition === "turn_started") {
          await waitForAgentRunStartWithTimeout(this.agentManager, agentId);
        }
      },
      onDelivered: (agentId, messageId) => this.messageReceipts.complete(agentId, messageId),
      onChange: (agentId, snapshot) => this.agentManager.setMessageQueue(agentId, snapshot),
    });
  }

  /** Loads held messages and hands each agent its next one whenever it goes idle. */
  private startAgentQueue(): void {
    this.unsubscribeAgentQueue = this.agentManager.subscribe((event) => {
      if (event.type !== "agent_state") return;
      const agent = event.agent;
      if (agent.lifecycle === "running") this.agentQueue.release(agent.id);
      const snapshot = this.agentQueue.snapshot(agent.id);
      if (snapshot && agent.messageQueue?.revision !== snapshot.revision) {
        this.agentManager.setMessageQueue(agent.id, snapshot);
        return;
      }
      this.agentQueue.kick(agent.id);
    });
    void (async () => {
      try {
        for (const agentId of await this.agentQueue.load()) this.agentQueue.kick(agentId);
      } catch (error) {
        this.logger.warn({ err: error }, "agent_queue.start_failed");
      }
    })();
  }

  private createWebSocketServer(
    server: HTTPServer,
    wsConfig: WebSocketServerConfig,
    auth: DaemonAuthConfig | undefined,
  ): WebSocketServer {
    const password = auth?.password;
    const wss = new WebSocketServer({
      server,
      path: "/ws",
      maxPayload: MAX_WS_FRAME_BYTES,
      handleProtocols: (protocols) =>
        wsConfig.daemonKeyPair && protocols.has(DIRECT_E2EE_SUBPROTOCOL)
          ? selectDirectE2eeProtocol(protocols)
          : selectWebSocketProtocol(protocols, password),
      verifyClient: ({ req }, callback) => {
        this.verifyWsUpgrade(
          req,
          wsConfig.getAllowedOrigins?.() ?? wsConfig.allowedOrigins ?? new Set(),
          wsConfig.getHostnames?.() ?? wsConfig.hostnames,
          callback,
        );
      },
    });
    wss.on("connection", (ws, request) => {
      if (wsConfig.daemonKeyPair && ws.protocol === DIRECT_E2EE_SUBPROTOCOL) {
        void this.attachDirectE2eeSocket(ws, request, wsConfig.daemonKeyPair);
        return;
      }
      if (wsConfig.daemonKeyPair && ws.protocol === UPGRADE_CARRIER_ACCEPTED_SUBPROTOCOL) {
        // Noise msg1 rode in the upgrade (HS1): same handshake, answered as the first frame.
        const carried = readUpgradeCarrier(offeredWebSocketProtocols(request));
        void this.attachDirectE2eeSocket(ws, request, wsConfig.daemonKeyPair, carried);
        return;
      }
      const trustLoopback = wsConfig.trustLoopback;
      if (wsConfig.directE2ee === "required" && !isSameMachineRequest(request, { trustLoopback })) {
        // PASEO_TRUST_LOOPBACK=false: a client from this machine may still prove itself with the
        // local credential in its hello (it never sends a bearer header). Checked at the hello.
        if (isSameMachineRequest(request) && !hasUpgradeCredential(request)) {
          this.localCredentialOnlySockets.add(ws);
          void this.attachAuthenticatedSocket(ws, request, password);
          return;
        }
        this.logger.warn(
          extractSocketRequestMetadata(request),
          "Rejected plaintext WebSocket from another machine (direct E2EE required)",
        );
        ws.close(WS_CLOSE_DIRECT_E2EE_REQUIRED, DIRECT_E2EE_REQUIRED_REASON);
        return;
      }
      void this.attachAuthenticatedSocket(ws, request, password);
    });
    return wss;
  }

  private startRuntimeMetricsInterval(): void {
    this.eventLoopDelayMonitor = monitorEventLoopDelay({
      resolution: EVENT_LOOP_DELAY_RESOLUTION_MS,
    });
    this.eventLoopDelayMonitor.enable();
    const runtimeMetricsInterval = setInterval(() => {
      this.flushRuntimeMetrics();
    }, WS_RUNTIME_METRICS_FLUSH_MS);
    this.runtimeMetricsInterval = runtimeMetricsInterval;
    (runtimeMetricsInterval as unknown as { unref?: () => void }).unref?.();
    const trafficCountsInterval = setInterval(() => {
      this.flushTrafficCounts();
    }, TRAFFIC_COUNTS_FLUSH_MS);
    this.trafficCountsInterval = trafficCountsInterval;
    (trafficCountsInterval as unknown as { unref?: () => void }).unref?.();
  }

  private flushTrafficCounts(options?: { final?: boolean }): void {
    try {
      this.trafficCounts.flush(options);
    } catch (err) {
      this.logger.warn({ err }, "traffic_counts.write_failed");
    }
  }

  private startApplicationSocketLeaseInterval(): void {
    const interval = setInterval(() => {
      for (const ws of this.applicationSocketLease.listExpired()) {
        this.closePhysicalSocket({
          ws,
          logMessage: "Closing physical WebSocket with expired application lease",
        });
      }
    }, APPLICATION_SOCKET_LEASE_CHECK_INTERVAL_MS);
    this.applicationSocketLeaseInterval = interval;
    (interval as unknown as { unref?: () => void }).unref?.();
  }

  // Main-loop stall visibility: terminal frames and agent traffic share one event
  // loop, so delay percentiles here are the ground truth for "the daemon is busy".
  private snapshotEventLoopDelay(): { p50Ms: number; p99Ms: number; maxMs: number } | null {
    const monitor = this.eventLoopDelayMonitor;
    if (!monitor) {
      return null;
    }
    // The histogram holds whole timer intervals; report the delay beyond the sampling interval.
    const toMs = (nanoseconds: number): number =>
      Math.max(0, Math.round((nanoseconds / 1e6 - EVENT_LOOP_DELAY_RESOLUTION_MS) * 10) / 10);
    const snapshot = {
      p50Ms: toMs(monitor.percentile(50)),
      p99Ms: toMs(monitor.percentile(99)),
      maxMs: toMs(monitor.max),
    };
    monitor.reset();
    return snapshot;
  }

  private verifyWsUpgrade(
    req: IncomingMessage,
    allowedOrigins: Set<string>,
    hostnames: HostnamesConfig | undefined,
    callback: (res: boolean, code?: number, message?: string) => void,
  ): void {
    if (this.connectionLifecycle !== "accepting") {
      callback(false, 503, "Server not ready");
      return;
    }

    const requestMetadata = extractSocketRequestMetadata(req);
    const origin = requestMetadata.origin;
    const requestHost = requestMetadata.host ?? null;
    if (requestHost && !isHostnameAllowed(requestHost, hostnames)) {
      this.incrementRuntimeCounter("hostRejected");
      this.logger.warn(
        { ...requestMetadata, host: requestHost },
        "Rejected connection from disallowed host",
      );
      callback(false, 403, "Host not allowed");
      return;
    }
    const sameOrigin = isWebSocketSameOrigin(origin, requestHost);

    if (!origin || allowedOrigins.has("*") || allowedOrigins.has(origin) || sameOrigin) {
      callback(true);
    } else {
      this.incrementRuntimeCounter("originRejected");
      this.logger.warn({ ...requestMetadata, origin }, "Rejected connection from origin");
      callback(false, 403, "Origin not allowed");
    }
  }

  /**
   * A direct socket that asked for end-to-end encryption: run the relay's secure channel
   * (protected Noise NK only; there are no legacy direct clients to stay compatible with)
   * keyed to the daemon key from pairing, then admit it like any direct socket. Bearer
   * headers are ignored here: credentials are read only from the encrypted hello.
   */
  private async attachDirectE2eeSocket(
    ws: WebSocket,
    request: IncomingMessage,
    daemonKeyPair: KeyPair,
    carried: string | Error | null = null,
  ): Promise<void> {
    if (carried instanceof Error) {
      // A present but malformed carrier fails like a malformed in-band hello. Never log msg1.
      this.logger.warn(
        {
          transport: "direct_e2ee",
          ...extractSocketRequestMetadata(request),
          err: carried,
        },
        "relay_e2ee_handshake_failed",
      );
      ws.close(1011, "E2EE handshake failed");
      return;
    }
    await admitSecuredRelaySocket(
      ws,
      {
        daemonKeyPair,
        ...(carried !== null ? { carriedMsg1: carried } : {}),
        logger: this.logger.child({
          transport: "direct_e2ee",
          ...extractSocketRequestMetadata(request),
        }),
        requireProtectedMode: () => true,
      },
      async ({ socket, securityMode }) => {
        this.directSocketSecurityModes.set(socket, securityMode);
        await this.attachSocket(socket, request, undefined, false, null);
      },
    );
  }

  private async attachAuthenticatedSocket(
    ws: WebSocket,
    request: IncomingMessage,
    password: string | undefined,
  ): Promise<void> {
    // Header validation is asynchronous. Buffer frames until the socket has a
    // pending hello handler so an eager client cannot lose its first message.
    ws.pause();
    try {
      // COMPAT(headerAuth): added in v0.9.1, remove after 2027-03-24.
      const protocol = extractWsBearerProtocol(request.headers["sec-websocket-protocol"]);
      const token =
        extractHttpBearerToken(request.headers.authorization) ?? extractWsBearerToken(protocol);
      const hasHeaderCredential = token !== null;
      if (password && hasHeaderCredential) {
        const requestMetadata = extractSocketRequestMetadata(request);
        const isAuthorized = await isBearerTokenValidAsync({ password, token });
        if (!isAuthorized) {
          const reason = "Incorrect password";
          this.logger.warn(
            { ...requestMetadata, hasToken: true },
            "Rejected WebSocket connection with invalid daemon password",
          );
          ws.close(WS_CLOSE_DAEMON_AUTH_FAILED, reason);
          return;
        }
        this.passwordHeaderSockets.add(ws);
      }

      // Sudo roles (sudoChannelOf): a header checked against the daemon password proved it, like
      // a password hello (the daemon-served web app connects this way); without a daemon password
      // the header proves nothing, like an open hello.
      if (hasHeaderCredential) this.socketAdmissionMethods.set(ws, password ? "password" : "open");
      await this.attachSocket(
        ws,
        request,
        undefined,
        false,
        hasHeaderCredential ? OWNER_SESSION_ADMISSION : null,
      );
    } finally {
      ws.resume();
    }
  }

  public broadcast(message: WSOutboundMessage): void {
    if (message.type === "session") {
      for (const connection of new Set(this.sessions.values())) {
        connection.session.publish(message.message);
      }
      return;
    }
    this.sendMessageToSockets(this.sessions.keys(), message);
  }

  public listSessions(): Session[] {
    return Array.from(
      new Set(
        [...this.sessions.values(), ...this.externalSessionsByKey.values()].map(
          (connection) => connection.session,
        ),
      ),
    );
  }

  public publishProjectUpdate(update: ProjectUpdate): void {
    for (const session of this.listSessions()) {
      void session
        .emitProjectUpdate(update)
        .catch((error) => this.logger.warn({ err: error }, "Failed to publish project update"));
    }
  }

  public publishScriptStatusUpdate(message: ScriptStatusUpdateMessage): void {
    for (const session of this.listSessions()) {
      session.emitServerMessage(message);
    }
  }

  public publishSpeechReadiness(readiness: SpeechReadinessSnapshot | null): void {
    this.updateServerCapabilities(buildServerCapabilities({ readiness }));
  }

  public updateServerCapabilities(capabilities: ServerCapabilities | null | undefined): void {
    const next = capabilities ?? undefined;
    if (areServerCapabilitiesEqual(this.serverCapabilities, next)) {
      return;
    }
    this.serverCapabilities = next;
    this.broadcastCapabilitiesUpdate();
  }

  public async attachExternalSocket(
    ws: WebSocketLike,
    metadata?: ExternalSocketMetadata,
    admission: SessionAdmission | null = null,
    initialHello?: WSHelloMessage,
  ): Promise<void> {
    if (metadata?.transport === "relay") {
      this.incrementRuntimeCounter("relayExternalSocketAttached");
    }
    await this.attachSocket(ws, undefined, metadata, false, admission, initialHello);
  }

  public async attachPluginSocket(
    pluginId: string,
    ws: WebSocketLike,
  ): Promise<{ closed: Promise<void> }> {
    if (this.connectionLifecycle === "stopping") {
      throw new Error(`Cannot attach plugin session while shutting down: ${pluginId}`);
    }
    let resolve: () => void = () => undefined;
    const closed = new Promise<void>((finish) => {
      resolve = finish;
    });
    this.pluginSocketIds.set(ws, pluginId);
    this.pluginSocketCleanup.set(ws, resolve);
    try {
      await this.attachSocket(ws, undefined, undefined, true, OWNER_SESSION_ADMISSION);
    } catch (error) {
      this.pluginSocketIds.delete(ws);
      this.finishPluginSocketCleanup(ws);
      throw error;
    }
    return { closed };
  }

  public updatePrincipalPermissions(
    principalId: string,
    permissions: readonly DaemonPermission[],
  ): void {
    for (const pending of this.pendingConnections.values()) {
      if (pending.admission?.principalId === principalId) {
        pending.admission = { ...pending.admission, permissions };
      }
    }
    for (const connection of new Set(this.externalSessionsByKey.values())) {
      if (connection.principalId === principalId) {
        connection.session.setPermissions(permissions);
      }
    }
  }

  public prepareForShutdown(): void {
    this.connectionLifecycle = "stopping";
  }

  public beginAcceptingConnections(): void {
    if (this.connectionLifecycle === "starting") {
      this.connectionLifecycle = "accepting";
    }
  }

  public async close(): Promise<void> {
    this.prepareForShutdown();
    this.unsubscribeAgentQueue?.();
    this.unsubscribeAgentQueue = null;
    this.sudoApprovals.close();
    this.unsubscribeSpeechReadiness?.();
    this.unsubscribeSpeechReadiness = null;
    this.unsubscribeDaemonConfigChange?.();
    this.unsubscribeDaemonConfigChange = null;
    this.unsubscribeTerminalActivity?.();
    this.unsubscribeTerminalActivity = null;
    if (this.runtimeMetricsInterval) {
      clearInterval(this.runtimeMetricsInterval);
      this.runtimeMetricsInterval = null;
    }
    if (this.trafficCountsInterval) {
      clearInterval(this.trafficCountsInterval);
      this.trafficCountsInterval = null;
    }
    if (this.applicationSocketLeaseInterval) {
      clearInterval(this.applicationSocketLeaseInterval);
      this.applicationSocketLeaseInterval = null;
    }
    this.applicationSocketLease.clear();
    this.flushRuntimeMetrics({ final: true });
    this.flushTrafficCounts({ final: true });
    this.eventLoopDelayMonitor?.disable();
    this.eventLoopDelayMonitor = null;

    const uniqueConnections = new Set<SessionConnection>([
      ...this.sessions.values(),
      ...this.externalSessionsByKey.values(),
    ]);

    const pendingSockets = new Set<WebSocketLike>(this.pendingConnections.keys());
    for (const pending of this.pendingConnections.values()) {
      if (pending.helloTimeout) {
        clearTimeout(pending.helloTimeout);
        pending.helloTimeout = null;
      }
    }

    const cleanupPromises: Promise<void>[] = [];
    for (const connection of uniqueConnections) {
      if (connection.lifecycle === "reconnectable" && connection.externalDisconnectCleanupTimeout) {
        clearTimeout(connection.externalDisconnectCleanupTimeout);
        connection.externalDisconnectCleanupTimeout = null;
      }

      cleanupPromises.push(Promise.resolve(connection.session.cleanup()));
      for (const ws of connection.sockets) {
        cleanupPromises.push(
          new Promise<void>((resolve) => {
            // WebSocket.CLOSED = 3
            if (ws.readyState === 3) {
              resolve();
              return;
            }
            ws.once("close", () => resolve());
            ws.close();
          }),
        );
      }
    }

    for (const ws of pendingSockets) {
      cleanupPromises.push(
        new Promise<void>((resolve) => {
          if (ws.readyState === 3) {
            resolve();
            return;
          }
          ws.once("close", () => resolve());
          ws.close();
        }),
      );
    }

    await Promise.all(cleanupPromises);
    this.providerSnapshotManager.destroy();
    this.checkoutDiffManager.dispose();
    await this.workspaceGitService.dispose();
    this.pendingConnections.clear();
    this.sessions.clear();
    this.socketIdentities.clear();
    this.externalSessionsByKey.clear();
    this.wss.close();
  }

  /**
   * A heartbeat is answered in the turn that reads it: plain JSON straight to the socket, which
   * every client reads between compressed frames. The usual way out goes through the send queue and
   * zstd on the libuv pool, so after a busy spell the answer to a brand-new connection, which the
   * event loop writes itself, came first; the client then took its healthy socket for a dead one
   * and dropped it ("Connection stalled").
   */
  private sendPong(ws: WebSocketLike): void {
    this.sendFrameNow(ws, PONG_FRAME, outboundFrameByteLength(PONG_FRAME), () => {
      this.runtimeMetrics.recordOutboundMessage(PONG_MESSAGE, ws.bufferedAmount);
    });
  }

  private sendToClient(ws: WebSocketLike, message: WSOutboundMessage): void {
    this.sendMessageToSockets([ws], message, true);
  }

  private sendMessageToSockets(
    sockets: Iterable<WebSocketLike>,
    message: WSOutboundMessage,
    reportRejection = false,
  ): void {
    const writableSockets = [...sockets].filter((ws) => {
      if (
        message.type === "session" &&
        this.sessions.get(ws)?.session.delivery.permits(ws, message.message) !== true
      ) {
        this.incrementRuntimeCounter("applicationJsonRejected");
        // Legacy broadcasts intentionally exclude modern sockets. Targeted failures are bugs.
        if (reportRejection)
          this.logger.warn(
            {
              messageType: message.message.type,
              status:
                message.message.type === "status" ? message.message.payload.status : undefined,
            },
            "ws_application_delivery_denied",
          );
        return false;
      }
      return this.ensureOutboundCapacity(ws, 0);
    });
    if (writableSockets.length === 0) {
      return;
    }

    checkOutboundContract(message);
    let sharedPayload: string | null = null;
    const serialize = (ws: WebSocketLike): string => {
      const compact = this.compactV2Sockets.get(ws);
      if (compact)
        return JSON.stringify(
          encodeCompactV2(message, { state: compact, hashFeatures: hashServerFeatures }),
        );
      sharedPayload ??= JSON.stringify(message);
      return sharedPayload;
    };

    for (const ws of writableSockets) {
      let payload: string;
      try {
        payload = serialize(ws);
      } catch (err) {
        this.logger.warn({ err }, "ws_serialize_failed");
        return;
      }
      const payloadBytes = outboundFrameByteLength(payload);
      const recordSent = () => {
        this.runtimeMetrics.recordOutboundMessage(message, ws.bufferedAmount);
      };
      const queue = this.priorityQueues.get(ws);
      if (queue) {
        if (
          message.type === "session" &&
          message.message.type === "fetch_agent_timeline_response" &&
          message.message.payload.direction !== "before" &&
          !message.message.payload.requestId?.startsWith(NOTIFIED_PUSH_PREFIX)
        )
          this.inferredFocus.set(ws, message.message.payload.agentId);
        const { lane, domain } = decideLane(message, payloadBytes, this.laneContextFor(ws, queue));
        queue.enqueue(payload, lane, domain, recordSent, this.shouldLinger(ws, message));
        continue;
      }
      this.sendPayloadToSocket(ws, payload, payloadBytes, recordSent);
    }
  }

  /**
   * priority_sync (PS2d): hello.f names the chat to show first (notification tap). Answer it like a
   * fetch_agent_timeline_request sent right after the hello, so the page follows server_info in the
   * same flight instead of one round trip later, ahead of the directory the client asks for next.
   */
  /**
   * sync_cursors (R9): resume{cursors} from the hello, answered right after server_info with no
   * extra round trip (sync.heads, and a fetch_agent_timeline_response per chat cursor).
   */
  private answerHelloResume(
    ws: WebSocketLike,
    connection: SessionConnection,
    hello: WSHelloMessage,
  ): void {
    if (!hello.rs) return;
    void connection.session.resumeSync(hello.rs, ws).catch((error: unknown) => {
      connection.connectionLogger.warn({ err: error }, "hello_resume_failed");
    });
  }

  private answerHelloPriorityChat(
    ws: WebSocketLike,
    connection: SessionConnection,
    hello: WSHelloMessage,
  ): void {
    const f = hello.f;
    if (!f || !this.priorityQueues.has(ws)) return;
    this.inferredFocus.set(ws, f.a);
    const parsed = WSSessionInboundSchema.safeParse({
      type: "session",
      message: {
        type: "fetch_agent_timeline_request",
        agentId: f.a,
        requestId: f.r,
        direction: f.c ? "after" : "tail",
        ...(f.c ? { cursor: f.c } : {}),
        limit: 40,
        projection: "projected",
      },
    });
    if (!parsed.success) return;
    void this.dispatchSessionMessage(ws, connection, parsed.data).catch((error: unknown) => {
      connection.connectionLogger.warn({ err: error }, "hello_priority_chat_failed");
    });
  }

  /**
   * priority_sync live coalescing: live rows wait up to LINGER_MS to share a frame. Never delayed:
   * the first text of a turn (first word), turn end (flushes the rest), permissions and attention.
   */
  private shouldLinger(ws: WebSocketLike, message: WSOutboundMessage): boolean {
    if (message.type !== "session" || message.message.type !== "agent_stream") return false;
    if (process.env.PASEO_PRIORITY_LINGER_MS === "0") return false;
    const { agentId, event } = message.message.payload;
    let sent = this.turnTextSent.get(ws);
    if (!sent) {
      sent = new Set();
      this.turnTextSent.set(ws, sent);
    }
    switch (event.type) {
      case "turn_started":
        sent.delete(agentId);
        return true;
      case "turn_completed":
      case "turn_failed":
      case "turn_canceled":
        sent.delete(agentId);
        return false;
      case "timeline":
        if (event.item.type === "assistant_message" && !sent.has(agentId)) {
          sent.add(agentId);
          return false;
        }
        return true;
      case "permission_requested":
      case "permission_resolved":
      case "attention_required":
        return false;
      default:
        return true;
    }
  }

  private sendPayloadToSocket(
    ws: WebSocketLike,
    payload: string,
    payloadBytes: number,
    recordSent: () => void,
  ): void {
    const socketCompressor = this.frameCompressors.get(ws);
    // Checked sockets sequence every JSON frame, small ones too, so a reset can resend them all.
    if (socketCompressor instanceof ZstdJsonFrameCompressor) {
      this.sendFrameToClient(ws, socketCompressor.compress(payload), payloadBytes, recordSent);
      return;
    }
    const compressor =
      socketCompressor instanceof CheckedJsonFrameCompressor ||
      payload.length >= COMPRESSED_JSON_MIN_BYTES
        ? socketCompressor
        : undefined;
    const frame = compressor ? compressor.compress(payload) : payload;
    this.sendFrameToClient(
      ws,
      frame,
      compressor ? outboundFrameByteLength(frame) : payloadBytes,
      recordSent,
    );
  }

  private sendBinaryToClient(ws: WebSocketLike, frame: Uint8Array, reportRejection = true): void {
    // priority_sync: a binary frame (terminal, file) must not overtake JSON of its own stream,
    // which sits in lanes 0–1 (G8: flushing every lane dumped history pages onto the link).
    this.priorityQueues.get(ws)?.flushThrough(BINARY_ORDER_LANE);
    if (!this.sessions.get(ws)?.session.delivery.permitsBinary(ws, frame)) {
      this.incrementRuntimeCounter("applicationBinaryRejected");
      if (reportRejection)
        this.logger.warn({ bytes: frame.byteLength }, "ws_application_binary_delivery_denied");
      return;
    }
    this.sendFrameToClient(ws, frame, outboundFrameByteLength(frame), () => {
      this.runtimeMetrics.recordOutboundBinaryFrame(ws.bufferedAmount);
    });
  }

  private async sendBinaryToClientAndWait(ws: WebSocketLike, frame: Uint8Array): Promise<void> {
    this.priorityQueues.get(ws)?.flushThrough(BINARY_ORDER_LANE);
    if (!this.sessions.get(ws)?.session.delivery.permitsBinary(ws, frame)) {
      this.incrementRuntimeCounter("applicationBinaryRejected");
      this.logger.warn({ bytes: frame.byteLength }, "ws_application_binary_delivery_denied");
      return;
    }
    // Behind any JSON frames still being compressed for this socket.
    await this.orderedSenders.get(ws)?.drain();
    try {
      const sent = await sendBoundedPhysicalFrameAndWait({
        socket: ws,
        frame,
        onHighWater: () => this.closeAtOutboundHighWater(ws),
      });
      if (!sent) {
        throw new Error("Physical WebSocket is not open");
      }
      this.runtimeMetrics.recordOutboundBinaryFrame(ws.bufferedAmount);
    } catch (err) {
      this.logger.warn({ err }, "ws_send_failed");
      throw err;
    }
  }

  private sendFrameToClient(
    ws: WebSocketLike,
    frame: string | Uint8Array | Promise<Uint8Array>,
    frameBytes: number,
    recordSent: () => void,
  ): void {
    const ordered = this.orderedSenders.get(ws);
    if (ordered) {
      ordered.push(
        frame,
        frameBytes,
        (ready) => this.sendFrameNow(ws, ready, outboundFrameByteLength(ready), recordSent),
        (err) => {
          this.logger.warn({ err }, "ws_frame_compression_failed");
          this.closePhysicalSocket({ ws, logMessage: "Closing socket: frame compression failed" });
        },
      );
      return;
    }
    if (frame instanceof Promise) throw new Error("asynchronous frame on a synchronous socket");
    this.sendFrameNow(ws, frame, frameBytes, recordSent);
  }

  private sendFrameNow(
    ws: WebSocketLike,
    frame: string | Uint8Array,
    frameBytes: number,
    recordSent: () => void,
  ): void {
    try {
      const sent = sendBoundedPhysicalFrame({
        socket: ws,
        frame,
        frameBytes,
        onHighWater: () => this.closeAtOutboundHighWater(ws),
      });
      if (sent) recordSent();
    } catch (err) {
      this.logger.warn({ err }, "ws_send_failed");
    }
  }

  private ensureOutboundCapacity(ws: WebSocketLike, frameBytes: number): boolean {
    if (ws.readyState !== 1) return false;
    const queued = this.orderedSenders.get(ws)?.pendingBytes ?? 0;
    if (physicalSocketHasCapacity(ws, frameBytes + queued)) return true;

    this.closeAtOutboundHighWater(ws);
    return false;
  }

  private closeAtOutboundHighWater(ws: WebSocketLike): void {
    this.closePhysicalSocket({
      ws,
      logMessage: "Closing physical WebSocket at outbound high-water mark",
      logFields: {
        bufferedAmount: ws.bufferedAmount,
        maxBufferedBytes: MAX_PHYSICAL_SOCKET_BUFFERED_BYTES,
      },
    });
  }

  private closePhysicalSocket(params: ClosePhysicalSocketParams): void {
    const { ws, logMessage, logFields } = params;
    this.applicationSocketLease.release(ws);
    if (ws.readyState !== 1) {
      return;
    }
    const identity = this.socketIdentities.get(ws);
    this.logger.warn(
      {
        ...(identity ? toConnectionLogFields(identity) : {}),
        ...logFields,
      },
      logMessage,
    );
    try {
      // A close frame queues behind application data, so it cannot enforce a
      // hard memory cutoff. Production transports expose terminate().
      if (ws.terminate) {
        ws.terminate();
      } else {
        ws.close();
      }
    } catch (err) {
      this.logger.warn(
        { err, ...(identity ? toConnectionLogFields(identity) : {}) },
        "ws_close_failed",
      );
    }
  }

  private sendToConnection(connection: SessionConnection, message: WSOutboundMessage): void {
    this.sendMessageToSockets(connection.sockets, message);
  }

  private sendBinaryToConnection(connection: SessionConnection, frame: Uint8Array): void {
    for (const ws of connection.sockets) {
      this.sendBinaryToClient(ws, frame, false);
    }
  }

  private async attachSocket(
    ws: WebSocketLike,
    request?: unknown,
    metadata?: ExternalSocketMetadata,
    allowDuringStartup = false,
    admission: SessionAdmission | null = null,
    initialHello?: WSHelloMessage,
  ): Promise<void> {
    if (
      this.connectionLifecycle === "stopping" ||
      (this.connectionLifecycle === "starting" && !allowDuringStartup)
    ) {
      try {
        ws.close(WS_CLOSE_SERVER_SHUTDOWN, "Server shutting down");
      } catch {
        // ignore close errors
      }
      return;
    }

    const requestMetadata = extractSocketRequestMetadata(request);
    const identity = createWebSocketConnectionIdentity(requestMetadata, metadata);
    const tcpPorts = extractTcpPorts(request);
    if (tcpPorts) this.socketTcpPorts.set(ws, tcpPorts);
    const directSecurityMode = this.directSocketSecurityModes.get(ws);
    if (directSecurityMode) identity.securityMode = directSecurityMode;
    this.socketIdentities.set(ws, identity);
    const connectionLogger = this.logger.child(toConnectionLogFields(identity));

    const pending: PendingConnection = {
      connectionLogger,
      helloTimeout: null,
      identity,
      admission,
      authenticating: false,
    };
    const timeout = setTimeout(() => {
      if (this.pendingConnections.get(ws) !== pending) {
        return;
      }
      pending.helloTimeout = null;
      this.pendingConnections.delete(ws);
      pending.connectionLogger.warn(
        { ...toConnectionLogFields(identity), timeoutMs: HELLO_TIMEOUT_MS },
        "Closing connection due to missing hello",
      );
      try {
        ws.close(WS_CLOSE_HELLO_TIMEOUT, "Hello timeout");
      } catch {
        // ignore close errors
      }
    }, HELLO_TIMEOUT_MS);
    pending.helloTimeout = timeout;
    (timeout as unknown as { unref?: () => void }).unref?.();

    this.pendingConnections.set(ws, pending);
    this.incrementRuntimeCounter("connectedAwaitingHello");
    this.bindSocketHandlers(ws);

    pending.connectionLogger.info(
      {
        ...toConnectionLogFields(identity),
        totalPendingConnections: this.pendingConnections.size,
      },
      "Client connected; awaiting hello",
    );
    if (initialHello) await this.handleHelloSafely({ ws, message: initialHello, pending });
  }

  private createSessionConnection(params: {
    ws: WebSocketLike;
    clientId: string;
    appVersion: string | null;
    clientCapabilities: Record<string, unknown> | null;
    connectionLogger: pino.Logger;
    lifecycle: { kind: "reconnectable" } | { kind: "ephemeral-plugin"; pluginId: string };
    admission: SessionAdmission;
  }): SessionConnection {
    const { ws, clientId, appVersion, clientCapabilities, connectionLogger, lifecycle, admission } =
      params;
    let connection: SessionConnection | null = null;

    const session = this.createSocketSession({
      clientId,
      appVersion,
      clientCapabilities,
      permissions: admission.permissions,
      connectionLogger,
      onMessage: (msg) => {
        if (!connection) {
          return;
        }
        this.sendToConnection(connection, wrapSessionMessage(msg));
      },
      onMessageToSource: (source, msg) => {
        if (!connection || !connection.sockets.has(source as WebSocketLike)) {
          return;
        }
        this.sendToClient(source as WebSocketLike, wrapSessionMessage(msg));
      },
      onBinaryMessage: (frame) => {
        if (!connection) {
          return;
        }
        this.sendBinaryToConnection(connection, frame);
      },
      onBinaryMessageToSource: async (source, frame) => {
        if (!connection || !connection.sockets.has(source as WebSocketLike)) {
          throw new Error("File transfer source socket is no longer attached");
        }
        await this.sendBinaryToClientAndWait(source as WebSocketLike, frame);
      },
      getTransportBufferedAmount: (source) => {
        if (!connection) {
          return null;
        }
        if (source) return (source as WebSocketLike).bufferedAmount ?? null;
        // Relay-attached sockets are a WebSocketLike that doesn't expose
        // bufferedAmount. Return null when no socket gives a signal so the
        // terminal fallback can't mistake "no signal" for "client keeping up";
        // a direct ws reports its real buffered bytes (0 when drained).
        let maxBuffered: number | null = null;
        for (const socket of connection.sockets) {
          if (typeof socket.bufferedAmount === "number") {
            maxBuffered = Math.max(maxBuffered ?? 0, socket.bufferedAmount);
          }
        }
        return maxBuffered;
      },
      onLifecycleIntent: (intent) => {
        this.onLifecycleIntent?.(intent);
      },
      hubExecutionAgents: admission.hubExecutionAgents,
      hubRelationships: this.hubRelationships ?? undefined,
    });

    const base: SessionConnectionBase = {
      session,
      principalId: admission.principalId,
      sessionKey: sessionConnectionKey(admission.principalId, clientId),
      clientId,
      appVersion,
      clientCapabilities,
      connectionLogger,
      sockets: new Set([ws]),
    };
    connection =
      lifecycle.kind === "ephemeral-plugin"
        ? { ...base, lifecycle: "ephemeral-plugin", pluginId: lifecycle.pluginId }
        : { ...base, lifecycle: "reconnectable", externalDisconnectCleanupTimeout: null };
    session.updateClientCapabilities(clientCapabilities, ws, appVersion);
    return connection;
  }

  private createSocketSession(options: SocketSessionOptions): Session {
    return new Session({
      sudo: {
        approvals: this.sudoApprovals,
        channelOf: (source) => this.sudoChannelOf(source),
        checkAsker: (source, claim) =>
          this.sudoAskerCheck(
            source ? (this.socketTcpPorts.get(source as WebSocketLike) ?? null) : null,
            claim,
          ),
      },
      browserToolsBroker: this.browserToolsBroker,
      clientId: options.clientId,
      appVersion: options.appVersion,
      clientCapabilities: options.clientCapabilities,
      permissions: options.permissions,
      onMessage: options.onMessage,
      onMessageToSource: options.onMessageToSource,
      onBinaryMessage: options.onBinaryMessage,
      onBinaryMessageToSource: options.onBinaryMessageToSource,
      getTransportBufferedAmount: options.getTransportBufferedAmount,
      onLifecycleIntent: options.onLifecycleIntent,
      logger: options.connectionLogger.child({ module: "session" }),
      onWorkspaceRecovered: async (workspace) => {
        await Promise.all(
          this.listSessions().map((activeSession) =>
            activeSession.refreshRecoveredWorkspaceForExternalMutation(workspace),
          ),
        );
      },
      publishScriptStatusUpdate: (message) => this.publishScriptStatusUpdate(message),
      downloadTokenStore: this.downloadTokenStore,
      pushNotifications: this.pushNotifications,
      paseoHome: this.paseoHome,
      worktreesRoot: this.worktreesRoot,
      agentManager: this.agentManager,
      agentStorage: this.agentStorage,
      messageReceipts: this.messageReceipts,
      agentQueue: this.agentQueue,
      creationService: this.creationService,
      projectRegistry: this.projectRegistry,
      workspaceRegistry: this.workspaceRegistry,
      workspaceLabelService: this.workspaceLabelService ?? undefined,
      directorySync: this.directorySync,
      scheduleService: this.scheduleService,
      checkoutDiffManager: this.checkoutDiffManager,
      github: this.github,
      workspaceGitService: this.workspaceGitService,
      workspaceAutoName: this.workspaceAutoName,
      daemonConfigStore: this.daemonConfigStore,
      pluginRuntime: this.pluginRuntime,
      orchestrationSkills: this.orchestrationSkills,
      mcpBaseUrl: this.mcpBaseUrl,
      terminalManager: this.terminalManager,
      providerSnapshotManager: this.providerSnapshotManager,
      hubExecutionAgents: options.hubExecutionAgents,
      hubRelationships: options.hubRelationships,
      serviceProxy: this.serviceProxy ?? undefined,
      scriptRuntimeStore: this.scriptRuntimeStore ?? undefined,
      workspaceSetupSnapshots: this.workspaceSetupSnapshots,
      workspaceSetupRuntime: this.workspaceSetupRuntime,
      onBranchChanged: this.onBranchChanged ?? undefined,
      getDaemonTcpPort: this.getDaemonTcpPort ?? undefined,
      getDaemonTcpHost: this.getDaemonTcpHost ?? undefined,
      serviceProxyPublicBaseUrl: this.serviceProxyPublicBaseUrl,
      resolveScriptHealth: this.resolveScriptHealth ?? undefined,
      dictation:
        this.dictation || this.speech
          ? {
              finalTimeoutMs: this.dictation?.finalTimeoutMs,
              stt: () => this.speech?.resolveDictationStt() ?? null,
              sttLanguage: this.speech?.resolveDictationSttLanguage() ?? "en",
              getSpeechReadiness: () => this.speech!.getReadiness(),
            }
          : undefined,
      serverId: this.serverId,
      daemonVersion: this.daemonVersion,
      daemonRuntimeConfig: this.daemonRuntimeConfig,
      getWebSocketRuntimeMetrics: () => this.lastRuntimeMetricsSnapshot,
    });
  }

  private clearPendingConnection(ws: WebSocketLike): PendingConnection | null {
    const pending = this.pendingConnections.get(ws);
    if (!pending) {
      return null;
    }
    if (pending.helloTimeout) {
      clearTimeout(pending.helloTimeout);
      pending.helloTimeout = null;
    }
    this.pendingConnections.delete(ws);
    return pending;
  }

  private async handleHello(params: {
    ws: WebSocketLike;
    message: WSHelloMessage;
    pending: PendingConnection;
  }): Promise<void> {
    const { ws, message, pending } = params;

    if (message.protocolVersion < 1) {
      this.clearPendingConnection(ws);
      pending.connectionLogger.warn(
        {
          receivedProtocolVersion: message.protocolVersion,
          expectedProtocolVersion: WS_PROTOCOL_VERSION,
        },
        "Rejected hello due to protocol version mismatch",
      );
      await this.rejectHello(ws, message, "incompatible_protocol");
      return;
    }

    pending.authenticating = true;
    if (!pending.admission && !(await this.admitPendingHello(ws, message, pending))) return;
    this.noteHeaderPasswordAdmission(ws, message, pending);

    const clientId = message.clientId.trim();
    if (clientId.length === 0) {
      this.clearPendingConnection(ws);
      pending.connectionLogger.warn("Rejected hello with empty clientId");
      try {
        ws.close(WS_CLOSE_INVALID_HELLO, "Invalid hello");
      } catch {
        // ignore close errors
      }
      return;
    }

    const pluginId = this.pluginSocketIds.get(ws);
    const expectedPluginClientId = pluginId ? createPluginClientId(pluginId) : null;
    if (
      (expectedPluginClientId !== null && clientId !== expectedPluginClientId) ||
      (expectedPluginClientId === null && isPluginClientId(clientId))
    ) {
      this.clearPendingConnection(ws);
      pending.connectionLogger.warn({ clientId }, "Rejected reserved plugin clientId");
      ws.close(WS_CLOSE_INVALID_HELLO, "Invalid plugin clientId");
      return;
    }

    this.clearPendingConnection(ws);
    const admitted = pending.admission;
    if (!admitted) throw new Error("Admitted hello has no session admission");
    pending.identity.clientId = clientId;
    if (message.appVersion) {
      pending.identity.appVersion = message.appVersion;
    }
    const sessionKey = sessionConnectionKey(admitted.principalId, clientId);
    const existing = pluginId ? undefined : this.externalSessionsByKey.get(sessionKey);
    if (existing) {
      this.resumeSession({ ws, message, pending, existing });
      return;
    }

    const connectionLogger = pending.connectionLogger.child({ clientId });
    this.incrementRuntimeCounter("helloNew");
    const connection = this.createSessionConnection({
      ws,
      clientId,
      appVersion: message.appVersion ?? null,
      clientCapabilities: message.capabilities ?? null,
      connectionLogger,
      lifecycle: pluginId ? { kind: "ephemeral-plugin", pluginId } : { kind: "reconnectable" },
      admission: admitted,
    });
    this.sessions.set(ws, connection);
    if (connection.lifecycle === "reconnectable") {
      this.externalSessionsByKey.set(sessionKey, connection);
    }
    pending.identity.sessionId = connection.session.getSessionId();
    this.negotiateFrameCompression(ws, message.capabilities);
    this.negotiatePrioritySync(ws, message.capabilities);
    this.negotiateCompactV2(ws, message.capabilities);
    this.sendSessionToken(ws, pending, admitted, connection.lifecycle);
    this.sendToClient(ws, this.createServerInfoMessage(connection.session));
    this.answerHelloPriorityChat(ws, connection, message);
    this.answerHelloResume(ws, connection, message);
    connection.connectionLogger.info(
      {
        ...toConnectionLogFields(pending.identity),
        resumed: false,
        totalSessions: this.sessions.size,
      },
      "Client connected via hello",
    );
  }

  private handleHelloSafely(params: {
    ws: WebSocketLike;
    message: WSHelloMessage;
    pending: PendingConnection;
  }): Promise<void> {
    return this.handleHello(params).catch((error: unknown) => {
      try {
        this.handleRawMessageError({
          ws: params.ws,
          data: "",
          error,
          log: params.pending.connectionLogger,
        });
      } catch {
        // The error reporter must not turn a connection failure into a process failure.
      } finally {
        try {
          params.ws.close(WS_CLOSE_INVALID_HELLO, "Invalid hello");
        } catch {
          // The transport may already be closed.
        }
      }
    });
  }

  /** Who this socket is to sudo approval (sudo/sudo-channel.ts). */
  private sudoChannelOf(source: object | undefined): SudoChannel {
    const ws = source as WebSocketLike | undefined;
    const identity = ws ? this.socketIdentities.get(ws) : undefined;
    if (!ws || !identity) return NO_SUDO_CHANNEL;
    return classifySudoChannel({
      method: this.socketAdmissionMethods.get(ws) ?? "preadmitted",
      transport: identity.transport,
      peer: identity.peer,
      directE2ee: this.directSocketSecurityModes.has(ws),
      plugin: this.pluginSocketIds.has(ws),
    });
  }

  /** A push for a new sudo request: who and what, never a password (there is none here). */
  private pushSudoRequest(request: SudoRequest): void {
    const command = request.argv.join(" ");
    const body = command.length > 160 ? `${command.slice(0, 157)}...` : command;
    void this.notifier
      .notify({
        source: "daemon",
        sender: request.requester,
        urgency: "attention",
        title: `Sudo request from ${request.requester}`,
        body: `${body} (open the app to see the full command)`,
        data: { kind: "sudo_request", serverId: this.serverId },
        collapseId: request.id,
      })
      .catch((err) => {
        this.logger.warn({ err }, "Failed to send sudo request push");
      });
  }

  private async admitPendingHello(
    ws: WebSocketLike,
    message: WSHelloMessage,
    pending: PendingConnection,
  ): Promise<boolean> {
    if (pending.admission) return true;
    if (this.refuseLoopbackWithoutLocalCredential(ws, message, pending)) return false;
    try {
      const binding = this.sessionTokenBinding(message, pending);
      const resolved = await resolveSessionAdmission({
        credential: message.auth,
        passwordHash: this.passwordHash,
        localCredential: this.credentialSource?.localCredential?.() ?? null,
        transport: pending.identity.transport === "relay" ? "relay" : "direct",
        verifySessionToken: (token) => this.sessionTokens.verify(token, binding),
        verifyPairingTicket: (ticket) => {
          const checked = this.pairingTickets.check(ticket, binding.clientId);
          if (!checked.ok) {
            pending.connectionLogger.warn(
              { reason: checked.reason },
              "Rejected hello with a pairing ticket",
            );
          }
          return checked.ok;
        },
      });
      if (this.pendingConnections.get(ws) !== pending) return false;
      if ("rejection" in resolved) {
        this.clearPendingConnection(ws);
        if (resolved.rejection === "session_token_invalid") {
          this.incrementRuntimeCounter("helloSessionTokenRejected");
        }
        await this.rejectHello(ws, message, resolved.rejection);
        return false;
      }
      pending.admission = resolved.admission;
      this.socketAdmissionMethods.set(ws, resolved.method);
      if (resolved.method === "sessionToken") this.incrementRuntimeCounter("helloSessionToken");
      this.noteTokenIssue(message, pending, resolved);
      return true;
    } catch (error) {
      pending.connectionLogger.error({ err: error }, "Failed to resolve hello credential");
      if (this.pendingConnections.get(ws) === pending) {
        this.clearPendingConnection(ws);
        await this.rejectHello(ws, message, "incorrect_password");
      }
      return false;
    }
  }

  /** Whether this hello gets a fresh token, and of which kind (device tokens: QR2). */
  private noteTokenIssue(
    message: WSHelloMessage,
    pending: PendingConnection,
    resolved: { method: AdmissionMethod; renewToken?: boolean; deviceToken?: boolean },
  ): void {
    const wantsDevice = message.capabilities?.[CLIENT_CAPS.deviceTokens] === true;
    const takesTokens = message.capabilities?.[CLIENT_CAPS.sessionTokens] === true || wantsDevice;
    pending.issueDeviceToken = wantsDevice;
    if (resolved.method === "pairingTicket") {
      pending.issueSessionToken = true;
      return;
    }
    if (!takesTokens) {
      pending.issueSessionToken = false;
      return;
    }
    if (resolved.method === "password") {
      pending.issueSessionToken = true;
      return;
    }
    // A token due for renewal; or a device-capable client still on a 24-hour token moves to a
    // device token now.
    pending.issueSessionToken =
      resolved.method === "sessionToken" &&
      (resolved.renewToken === true || (wantsDevice && resolved.deviceToken !== true));
  }

  /**
   * PASEO_TRUST_LOOPBACK=false: a plaintext loopback socket must say hello with the local
   * credential; a password or session token here may be a phone behind a userspace tailscaled.
   */
  private refuseLoopbackWithoutLocalCredential(
    ws: WebSocketLike,
    message: WSHelloMessage,
    pending: PendingConnection,
  ): boolean {
    if (!this.localCredentialOnlySockets.has(ws)) return false;
    if (message.auth?.kind === "localCredential") return false;
    this.clearPendingConnection(ws);
    pending.connectionLogger.warn(
      { credential: message.auth?.kind ?? "none" },
      "Rejected plaintext loopback WebSocket without the local credential",
    );
    try {
      ws.close(WS_CLOSE_DIRECT_E2EE_REQUIRED, DIRECT_E2EE_REQUIRED_REASON);
    } catch {
      // The transport may already be closed.
    }
    return true;
  }

  private sessionTokenBinding(
    message: WSHelloMessage,
    pending: PendingConnection,
  ): SessionTokenBinding {
    return { clientId: message.clientId.trim(), channel: sessionTokenChannel(pending.identity) };
  }

  /** The password was checked on the upgrade (COMPAT(headerAuth)): a capable client gets a token. */
  private noteHeaderPasswordAdmission(
    ws: WebSocketLike,
    message: WSHelloMessage,
    pending: PendingConnection,
  ): void {
    if (!this.passwordHeaderSockets.has(ws)) return;
    const wantsDevice = message.capabilities?.[CLIENT_CAPS.deviceTokens] === true;
    pending.issueDeviceToken = wantsDevice;
    pending.issueSessionToken =
      message.capabilities?.[CLIENT_CAPS.sessionTokens] === true || wantsDevice;
  }

  /** Sends a fresh per-device session token before server_info (never logged). */
  private sendSessionToken(
    ws: WebSocketLike,
    pending: PendingConnection,
    admission: SessionAdmission,
    lifecycle: SessionConnection["lifecycle"],
  ): void {
    // Plugin sockets are per-run and never reconnect: no token.
    if (lifecycle !== "reconnectable") return;
    if (!pending.issueSessionToken || !pending.identity.clientId) return;
    pending.issueSessionToken = false;
    const issued = this.sessionTokens.issue(
      admission,
      { clientId: pending.identity.clientId, channel: sessionTokenChannel(pending.identity) },
      {
        device: pending.issueDeviceToken === true,
        label: [
          pending.identity.appVersion ? `app ${pending.identity.appVersion}` : null,
          pending.identity.remoteAddress ? `from ${pending.identity.remoteAddress}` : null,
        ]
          .filter(Boolean)
          .join(", "),
      },
    );
    if (!issued) return;
    this.incrementRuntimeCounter("sessionTokenIssued");
    this.sendToClient(ws, { type: "session.token", ...issued });
  }

  /** Drops a device's session token (it must prove the password again). */
  public revokeSessionToken(clientId: string): boolean {
    return this.sessionTokens.revokeClient(clientId);
  }

  /** Drops every session token. */
  public revokeAllSessionTokens(): void {
    this.sessionTokens.revokeAll();
  }

  private async rejectHello(
    ws: WebSocketLike,
    hello: WSHelloMessage,
    reason:
      | "password_required"
      | "incorrect_password"
      | "incompatible_protocol"
      | "session_token_invalid"
      | "pairing_ticket_invalid",
  ): Promise<void> {
    // Older clients discard unknown frames, then use the close code and reason.
    // They never send hello.auth, so avoid sending an unknown envelope to them.
    if (hello.auth || hello.capabilities?.[CLIENT_CAPS.helloRejection] === true) {
      try {
        await ws.send(JSON.stringify({ type: "hello.rejected", reason, accepts: ["password"] }));
      } catch {
        // The close reason remains the compatibility signal.
      }
    }
    const closeReason = {
      password_required: "Password required",
      incorrect_password: "Incorrect password",
      incompatible_protocol: "Incompatible protocol version",
      session_token_invalid: "Session token invalid",
      pairing_ticket_invalid: "Pairing code expired or already used",
    }[reason];
    try {
      ws.close(
        reason === "incompatible_protocol"
          ? WS_CLOSE_INCOMPATIBLE_PROTOCOL
          : WS_CLOSE_DAEMON_AUTH_FAILED,
        closeReason,
      );
    } catch {
      // Ignore a transport that closed while the rejection was sent.
    }
  }

  private resumeSession(params: {
    ws: WebSocketLike;
    message: WSHelloMessage;
    pending: PendingConnection;
    existing: ReconnectableSessionConnection;
  }): void {
    const { ws, message, pending, existing } = params;
    this.incrementRuntimeCounter("helloResumed");
    if (existing.externalDisconnectCleanupTimeout) {
      clearTimeout(existing.externalDisconnectCleanupTimeout);
      existing.externalDisconnectCleanupTimeout = null;
    }
    const newAppVersion = message.appVersion ?? null;
    if (newAppVersion && newAppVersion !== existing.appVersion) {
      existing.appVersion = newAppVersion;
      existing.session.updateAppVersion(newAppVersion);
    }
    const newClientCapabilities = message.capabilities ?? null;
    // COMPAT(selectiveAgentTimeline): added in v0.1.106. Every capable resumed
    // hello resets membership before server_info so stale retained-session
    // state cannot leak. Remove after 2027-01-12.
    existing.session.updateClientCapabilities(newClientCapabilities, ws, newAppVersion);
    if (
      JSON.stringify(existing.clientCapabilities ?? null) !==
      JSON.stringify(newClientCapabilities ?? null)
    ) {
      existing.clientCapabilities = newClientCapabilities;
    }
    existing.sockets.add(ws);
    this.sessions.set(ws, existing);
    pending.identity.sessionId = existing.session.getSessionId();
    this.negotiateFrameCompression(ws, message.capabilities);
    this.negotiatePrioritySync(ws, message.capabilities);
    this.negotiateCompactV2(ws, message.capabilities);
    if (pending.admission)
      this.sendSessionToken(ws, pending, pending.admission, existing.lifecycle);
    this.sendToClient(ws, this.createServerInfoMessage(existing.session));
    this.answerHelloPriorityChat(ws, existing, message);
    this.answerHelloResume(ws, existing, message);
    pending.connectionLogger.info(
      {
        ...toConnectionLogFields(pending.identity),
        resumed: true,
        totalSessions: this.sessions.size,
      },
      "Client connected via hello",
    );
  }

  private buildServerInfoStatusPayload(session: Session): ServerInfoStatusPayload {
    return {
      status: "server_info",
      protocolVersion: WS_PROTOCOL_VERSION,
      serverId: this.serverId,
      hostname: getHostName(),
      version: this.daemonVersion,
      // DinoBot: display only; `version` stays the engine version every compat check uses.
      ...getDaemonDisplayInfo(),
      permissions: session.getPermissions(),
      // COMPAT(desktopManaged): added in v0.1.X, remove optional parsing after 2027-01-16.
      desktopManaged: this.daemonRuntimeConfig?.desktopManaged === true,
      ...(this.serverCapabilities ? { capabilities: this.serverCapabilities } : {}),
      features: {
        // COMPAT(relayProtectedSecurity): added in v0.13.0, remove gate after 2027-04-21.
        relayProtectedSecurity: true,
        usageSources: true,
        ownedSubscriptions: true,
        agentRequestReceipts: true,
        workspaceRequestReceipts: true,
        creationLifecycle: true,
        hubAgentRpc: true,
        backgroundWorkspaces: true,
        // COMPAT(directorySync): added in v0.3.x, remove gate after 2027-02-12.
        directorySync: true,
        // slimDirectory (B3): fetch_agents/fetch_workspaces accept `slim`. Only priority_sync apps
        // read it, so older apps (builds 3/7) keep byte-identical server_info.
        ...(session.supports(CLIENT_CAPS.prioritySync) ? { slimDirectory: true } : {}),
        // sync_cursors (R9): only clients that advertise it see the flag (older apps keep
        // byte-identical server_info). PASEO_SYNC_CURSORS=0 turns it off.
        ...(session.syncCursorsEnabled() ? { syncCursors: true } : {}),
        // COMPAT(workspaceLabels): added in v0.5.0, remove after 2027-08-14.
        ...(this.workspaceLabelService ? { workspaceLabels: true } : {}),
        // COMPAT(workspaceSetupRun): added in v0.7.3, remove gate after 2027-09-02.
        workspaceSetupRun: true,
        // COMPAT(providersSnapshot): keep optional until all clients rely on snapshot flow.
        providersSnapshot: true,
        // COMPAT(providersSnapshotCwd): added in v0.3.2, remove gate after 2027-02-10.
        providersSnapshotCwd: true,
        // COMPAT(checkoutForgeSetAutoMerge): added in v0.2.0-beta.1. Remove the
        // feature gate and legacy fallback after 2027-01-17 once the supported
        // daemon floor is >= v0.2.0.
        checkoutForgeSetAutoMerge: true,
        // COMPAT(checkoutGithubSetAutoMerge): added in v0.1.75 and retained as
        // the fallback for checkoutForgeSetAutoMerge. Stop advertising it after
        // 2027-01-17 once supported floors are >= v0.2.0.
        checkoutGithubSetAutoMerge: true,
        // COMPAT(githubCheckDetails): added in v0.1.92 and retained as the
        // fallback for forgeCheckDetails. Stop advertising it after 2027-01-17
        // once supported floors are >= v0.2.0.
        githubCheckDetails: true,
        // COMPAT(forgeCheckDetails): added in v0.2.0-beta.1. Remove the feature
        // gate and legacy fallback after 2027-01-17 once the supported daemon
        // floor is >= v0.2.0.
        forgeCheckDetails: true,
        // COMPAT(forgeSearch): added in v0.2.0-beta.1. Remove the feature gate
        // and legacy fallback after 2027-01-17 once the supported daemon floor
        // is >= v0.2.0.
        forgeSearch: true,
        // COMPAT(daemonStatusRpc): added in v0.1.76, remove gate after 2026-11-18.
        ...(this.advertiseDaemonStatusRpc ? { daemonStatusRpc: true } : {}),
        // COMPAT(daemonConfigReload): added in v0.4.0, remove gate after 2027-02-14.
        daemonConfigReload: true,
        // COMPAT(modelScope): provider.model_scope.* (Scoped / All model picker).
        modelScope: true,
        // COMPAT(relayConfig): added in v0.2.6, remove gate after 2027-01-31.
        ...(this.advertiseRelayConfig ? { relayConfig: true } : {}),
        // COMPAT(pushTokenRevocation): added in v0.3.2, remove gate after 2027-02-10.
        pushTokenRevocation: true,
        // COMPAT(plugins): added in v0.3.0, remove gate after 2027-08-07.
        plugins: true,
        pluginManagement: true,
        pluginGitManagement: true,
        pluginSourceInstallation: true,
        pluginSourceUpdates: true,
        pluginLogs: true,
        // COMPAT(pluginThemes): added in v0.5.0, remove gate after 2027-08-20.
        pluginThemes: true,
        pluginSettings: true,
        pluginTimelineItems: true,
        // COMPAT(skillManagement): added in v0.4.0, remove gate after 2027-08-16.
        skillManagement: true,
        // COMPAT(terminalRestoreModes): added in v0.1.81, remove gate after 2026-11-23.
        "terminal-restore-modes": true,
        // COMPAT(terminalInputModeReplay): added in v0.2.6, remove gate after 2027-02-02.
        "terminal-input-mode-replay": true,
        // COMPAT(terminalSizeOwnership): added in v0.2.6, remove gate after 2027-02-02.
        "terminal-size-ownership": true,
        workspaceTerminals: true,
        // COMPAT(rewind): added in v0.1.X, drop the gate when floor >= v0.1.X.
        rewind: true,
        // COMPAT(agentTimelinePromptIndex): added in v0.2.X, drop the gate when floor >= v0.2.X.
        agentTimelinePromptIndex: true,
        // COMPAT(agentHistorySearch): added in v0.3.0, remove gate after 2027-02-07.
        agentHistorySearch: true,
        // COMPAT(chatSearch): added in v0.11.3, remove gate after 2027-06-03.
        chatSearch: true,
        // COMPAT(checkoutRefresh): added in v0.1.86, remove gate after 2026-11-29.
        checkoutRefresh: true,
        // COMPAT(workspaceMultiplicity): added in v0.1.97, drop the gate when floor >= v0.1.97
        workspaceMultiplicity: true,
        // COMPAT(projectRemove): added in v0.1.97, drop the gate when floor >= v0.1.97.
        projectRemove: true,
        // COMPAT(projectAdd): added in v0.1.97, drop the gate when floor >= v0.1.97.
        projectAdd: true,
        // COMPAT(projectList): added in v0.2.4, drop the gate when floor >= v0.2.4.
        projectList: true,
        // COMPAT(worktreeRestore): keep through 2027-01-11 for clients older than v0.1.105.
        worktreeRestore: true,
        // COMPAT(workspaceRecovery): added in v0.1.105, remove after 2027-01-11 once daemon floor >= v0.1.105.
        workspaceRecovery: true,
        // COMPAT(workspaceFileEditing): added in v0.2.0, remove after 2027-01-18 once daemon floor >= v0.2.0.
        workspaceFileEditing: true,
        // COMPAT(providerUsageList): added in v0.1.98, drop the gate when daemon floor >= v0.1.98.
        providerUsageList: true,
        // COMPAT(agentDetach): added in v0.1.98, remove gate after 2026-12-19 once daemon floor >= v0.1.98.
        agentDetach: true,
        // COMPAT(agentThinkingUpdate): added in v0.2.4, remove gate after 2027-01-28.
        agentThinkingUpdate: true,
        // COMPAT(daemonDiagnostics): added in v0.1.100, remove gate after 2026-12-25 once daemon floor >= v0.1.100.
        daemonDiagnostics: true,
        // COMPAT(daemonSelfUpdate): added in v0.1.93, remove gate after 2026-12-13.
        daemonSelfUpdate: this.daemonRuntimeConfig?.desktopManaged !== true,
        // COMPAT(agentForkContext): added in v0.1.102, remove gate after 2026-12-28.
        agentForkContext: true,
        // COMPAT(agentForkContextCursor): added in v0.1.108, remove gate after 2027-01-14.
        agentForkContextCursor: true,
        // COMPAT(providerSubagents): added in v0.1.107, remove gate after 2027-01-12.
        providerSubagents: true,
        // COMPAT(projectedSubagentTimeline): added after v0.8.0, remove gates after 2027-03-14; retain advertisement.
        projectedSubagentTimeline: true,
        // COMPAT(providerSubagentNesting): added in v0.7, remove gate after 2027-03-04.
        providerSubagentNesting: true,
        // COMPAT(workspacePinning): added in v0.1.107, remove gate after 2027-01-12.
        workspacePinning: true,
        // COMPAT(workspaceMarkUnread): added in v0.5.0, remove after 2027-08-20.
        workspaceMarkUnread: true,
        // COMPAT(hubRelationship): added in v0.1.X, drop the gate when floor >= v0.1.X.
        hubRelationship: true,
        // COMPAT(projectGithubClone): added in v0.1.108, remove gate after 2027-01-15.
        projectGithubClone: true,
        // COMPAT(workspaceGithubRepositorySearch): added in v0.1.108, remove gate after 2027-01-15.
        workspaceGithubRepositorySearch: true,
        // COMPAT(projectCreateDirectory): added in v0.1.108, remove gate after 2027-01-15.
        projectCreateDirectory: true,
        // COMPAT(commitsList): added in v0.1.110, remove gate after 2027-01-16.
        commitsList: true,
        // COMPAT(commitBaseClassification): added in v0.2.0, remove gate after 2027-01-23.
        commitBaseClassification: true,
        // COMPAT(providerRemoval): added in v0.1.105, drop the gate when floor >= v0.1.105.
        providerRemoval: true,
        // COMPAT(importSessionWorkspaceTarget): added in v0.1.110, remove gate after 2027-01-16.
        importSessionWorkspaceTarget: true,
        // COMPAT(importSessionSearch): added in v0.7.3, remove gate after 2027-03-02.
        importSessionSearch: true,
        // COMPAT(forgeProviders): added in v0.2.0-beta.1. Drop the gate after
        // 2027-01-17 once the supported daemon floor is >= v0.2.0.
        forgeProviders: true,
        // COMPAT(selectiveAgentTimeline): added in v0.1.106, remove after 2027-01-12.
        selectiveAgentTimeline: true,
        explicitEventSubscriptions: true,
        // COMPAT(canonicalSubmittedPrompts): added in v0.2.6, remove gate after 2027-01-30.
        canonicalSubmittedPrompts: true,
        // COMPAT(messageReceivedAck): added in v0.11.2, remove gate after 2027-04-10.
        messageReceivedAck: true,
        // COMPAT(agentMessageQueue): added in v0.11.2, remove gate after 2027-04-10.
        agentMessageQueue: true,
        // COMPAT(compressedFrames): added in v0.11.2, remove gate after 2027-04-10.
        compressedFrames: process.env.PASEO_COMPRESSED_FRAMES !== "0",
        // COMPAT(networkDiagnostics): added in v0.11.2, remove gate after 2027-04-10.
        networkDiagnostics: true,
        // COMPAT(reconnectTimings): added in v0.11.3, remove gate after 2027-06-11.
        reconnectTimings: true,
        // COMPAT(compactTimeline): added in v0.11.2, remove gate after 2027-04-10.
        compactTimeline: true,
        // COMPAT(checkedUplink): added in v0.11.3, remove gate after 2027-04-10.
        checkedUplink: true,
        // COMPAT(dictationOpus): added in v0.11.3, remove gate after 2027-04-23.
        dictationOpus: process.env.PASEO_DICTATION_OPUS !== "0",
        // COMPAT(dictationResume): added in v0.11.3, remove gate after 2027-04-23.
        dictationResume: true,
        // COMPAT(leanTimeline): added in v0.11.3, remove gate after 2027-04-10.
        leanTimeline: true,
        // COMPAT(pluginEvents): added in v0.11.3, remove gate after 2027-04-10.
        pluginEvents: true,
        // COMPAT(sudoApproval): added in v0.11.3, remove gate after 2027-06-10.
        sudoApproval: this.sudoApprovals.enabled,
        // COMPAT(chatImages): added in v0.11.2, remove gate after 2027-04-10.
        chatImages: true,
        // COMPAT(imageUploads): added in v0.11.3, remove gate after 2027-05-20.
        imageUploads: true,
        // R11: acknowledged upload window with offset resume; PASEO_UPLOAD_ACKS=0 is the rollback.
        uploadAcks: uploadAcksEnabled(),
        agentMessageProvenance: true,
        // COMPAT(stableProjectIdentity): added in v0.1.109, remove gate after 2027-01-15.
        stableProjectIdentity: true,
        // COMPAT(workspaceScriptManagement): added in v0.1.105, remove gate after 2027-01-10.
        workspaceScriptManagement: true,
        // COMPAT(projectCustomIcon): added in v0.2.0, remove after 2027-01-20.
        projectCustomIcon: true,
        // COMPAT(fsEntryOps): added in v0.3.0, remove gate after 2027-02-08.
        fsEntryOps: true,
        // COMPAT(fsEntryDuplicate): added in v0.3.0, remove gate after 2027-02-09.
        fsEntryDuplicate: true,
        // COMPAT(checkoutDiscardChanges): added in v0.3.0, remove gate after 2027-02-08.
        checkoutDiscardChanges: true,
        // COMPAT(agentProfiles): added in v0.3.2, remove gate after 2027-02-11.
        agentProfiles: true,
        // COMPAT(agentConfigApply): added in v0.3.2, remove gate after 2027-02-11.
        agentConfigApply: true,
      },
    };
  }

  private createServerInfoMessage(session: Session): WSOutboundMessage {
    return {
      type: "session",
      message: {
        type: "status",
        payload: this.buildServerInfoStatusPayload(session),
      },
    };
  }

  private createDaemonConfigChangedMessage(config: MutableDaemonConfig): WSOutboundMessage {
    return wrapSessionMessage({
      type: "status",
      payload: {
        status: "daemon_config_changed",
        config,
      },
    });
  }

  private broadcastCapabilitiesUpdate(): void {
    for (const connection of new Set(this.sessions.values())) {
      if (
        ![...connection.sockets].some((socket) =>
          connection.session.wantsSourceEvent(socket, "status.server_info"),
        )
      )
        continue;
      connection.session.publish({
        type: "status",
        payload: this.buildServerInfoStatusPayload(connection.session),
      });
    }
  }

  private broadcastDaemonConfigChanged(config: MutableDaemonConfig): void {
    this.broadcast(this.createDaemonConfigChangedMessage(config));
  }

  private bindSocketHandlers(ws: WebSocketLike): void {
    // A photo on a slow uplink arrives over longer than the lease before its "message" fires;
    // without this the daemon cut the socket mid-upload and the app sent the photo again.
    onInboundBytes(ws, () => this.applicationSocketLease.renew(ws));
    ws.on("message", (...args: unknown[]) => {
      const data = args[0] as Buffer | ArrayBuffer | Buffer[] | string;
      this.handleRawMessage(ws, data);
    });

    ws.on("close", async (...args: unknown[]) => {
      const code = args[0];
      const reason = args[1];
      const compressor = this.frameCompressors.get(ws);
      if (compressor instanceof ZstdJsonFrameCompressor) compressor.dispose();
      this.orderedSenders.get(ws)?.close();
      this.priorityQueues.get(ws)?.close();
      await this.detachSocket(ws, {
        code: typeof code === "number" ? code : undefined,
        reason,
      });
    });

    ws.on("error", async (...args: unknown[]) => {
      const error = args[0];
      const err = error instanceof Error ? error : new Error(String(error));
      const active = this.sessions.get(ws);
      const pending = this.pendingConnections.get(ws);
      const log = active?.connectionLogger ?? pending?.connectionLogger ?? this.logger;
      log.error({ err }, "Client error");
      await this.detachSocket(ws, { error: err });
    });
  }

  // Voice mode was removed, so no agent has a voice speak handler or caller context. These
  // stay until bootstrap.ts stops passing them to the agent MCP tools (owned by another change).
  public resolveVoiceSpeakHandler(_callerAgentId: string): VoiceSpeakHandler | null {
    return null;
  }

  public resolveVoiceCallerContext(_callerAgentId: string): VoiceCallerContext | null {
    return null;
  }

  private async detachSocket(
    ws: WebSocketLike,
    details: {
      code?: number;
      reason?: unknown;
      error?: Error;
    },
  ): Promise<void> {
    this.applicationSocketLease.release(ws);
    const identity = this.socketIdentities.get(ws);
    const identityFields = identity ? toConnectionLogFields(identity) : {};
    const pending = this.clearPendingConnection(ws);
    if (pending) {
      this.incrementRuntimeCounter("pendingDisconnected");
      pending.connectionLogger.info(
        {
          ...identityFields,
          code: details.code,
          reason: stringifyCloseReason(details.reason),
        },
        "Pending client disconnected",
      );
      this.socketIdentities.delete(ws);
      this.finishPluginSocketCleanup(ws);
      return;
    }

    const connection = this.sessions.get(ws);
    if (!connection) {
      if (identity) {
        this.logger.info(
          {
            ...identityFields,
            code: details.code,
            reason: stringifyCloseReason(details.reason),
          },
          "Client socket closed without active session",
        );
        this.socketIdentities.delete(ws);
      }
      this.finishPluginSocketCleanup(ws);
      return;
    }

    this.sessions.delete(ws);
    connection.sockets.delete(ws);
    connection.session.clearAgentTimelineSubscription(ws);
    this.socketIdentities.delete(ws);

    if (connection.sockets.size === 0) {
      if (connection.lifecycle === "ephemeral-plugin") {
        this.pluginSocketIds.delete(ws);
        await this.cleanupConnection(connection, "Plugin session disconnected");
        this.finishPluginSocketCleanup(ws);
        return;
      }
      this.incrementRuntimeCounter("sessionDisconnectedWaitingReconnect");
      if (connection.externalDisconnectCleanupTimeout) {
        clearTimeout(connection.externalDisconnectCleanupTimeout);
      }
      const timeout = setTimeout(() => {
        if (connection.externalDisconnectCleanupTimeout !== timeout) {
          return;
        }
        connection.externalDisconnectCleanupTimeout = null;
        void this.cleanupConnection(connection, "Client disconnected (grace timeout)");
      }, EXTERNAL_SESSION_DISCONNECT_GRACE_MS);
      connection.externalDisconnectCleanupTimeout = timeout;

      connection.connectionLogger.info(
        {
          ...identityFields,
          code: details.code,
          reason: stringifyCloseReason(details.reason),
          reconnectGraceMs: EXTERNAL_SESSION_DISCONNECT_GRACE_MS,
        },
        "Client disconnected; waiting for reconnect",
      );
      return;
    }

    if (connection.sockets.size > 0) {
      this.incrementRuntimeCounter("sessionSocketDisconnectedAttached");
      connection.connectionLogger.info(
        {
          ...identityFields,
          remainingSockets: connection.sockets.size,
          code: details.code,
          reason: stringifyCloseReason(details.reason),
        },
        "Client socket disconnected; session remains attached",
      );
      return;
    }

    await this.cleanupConnection(connection, "Client disconnected");
    this.finishPluginSocketCleanup(ws);
  }

  private finishPluginSocketCleanup(ws: WebSocketLike): void {
    const resolve = this.pluginSocketCleanup.get(ws);
    if (!resolve) return;
    this.pluginSocketCleanup.delete(ws);
    resolve();
  }

  private async cleanupConnection(
    connection: SessionConnection,
    logMessage: string,
  ): Promise<void> {
    this.incrementRuntimeCounter("sessionCleanup");
    if (connection.lifecycle === "reconnectable" && connection.externalDisconnectCleanupTimeout) {
      clearTimeout(connection.externalDisconnectCleanupTimeout);
      connection.externalDisconnectCleanupTimeout = null;
    }

    for (const socket of connection.sockets) {
      this.sessions.delete(socket);
      this.socketIdentities.delete(socket);
    }
    connection.sockets.clear();
    if (connection.lifecycle === "reconnectable") {
      const existing = this.externalSessionsByKey.get(connection.sessionKey);
      if (existing === connection) {
        this.externalSessionsByKey.delete(connection.sessionKey);
      }
    }

    connection.connectionLogger.trace(
      { clientId: connection.clientId, totalSessions: this.sessions.size },
      logMessage,
    );
    await connection.session.cleanup();
  }

  private handleInvalidInboundMessage(args: {
    ws: WebSocketLike;
    parsed: unknown;
    parsedMessage: { success: false; error: { message: string } } & Record<string, unknown>;
    pendingConnection: PendingConnection | undefined;
    activeConnection: SessionConnection | undefined;
    log: pino.Logger;
  }): void {
    const { ws, parsed, parsedMessage, pendingConnection, activeConnection, log } = args;
    this.incrementRuntimeCounter("validationFailed");
    if (pendingConnection) {
      pendingConnection.connectionLogger.warn(
        { error: parsedMessage.error.message },
        "Rejected pending message before hello",
      );
      this.clearPendingConnection(ws);
      try {
        ws.close(WS_CLOSE_INVALID_HELLO, "Invalid hello");
      } catch {
        // ignore close errors
      }
      return;
    }

    const requestInfo = extractRequestInfoFromUnknownWsInbound(parsed);
    const isUnknownSchema =
      requestInfo?.requestId != null &&
      typeof parsed === "object" &&
      parsed != null &&
      "type" in parsed &&
      (parsed as { type?: unknown }).type === "session";

    log.warn(
      {
        clientId: activeConnection?.clientId,
        requestId: requestInfo?.requestId,
        requestType: requestInfo?.requestType,
        error: parsedMessage.error.message,
      },
      "WS inbound message validation failed",
    );

    activeConnection?.session.delivery.protocolFailure(ws, {
      ...requestInfo,
      error: isUnknownSchema
        ? `Unknown request, try upgrading the daemon (currently v${this.daemonVersion})`
        : `Invalid message: ${parsedMessage.error.message}`,
      code: isUnknownSchema ? "unknown_schema" : "invalid_message",
    });
  }

  private maybeHandleBinaryFrame(params: {
    ws: WebSocketLike;
    buffer: Buffer;
    activeConnection: SessionConnection | undefined;
    log: pino.Logger;
  }): boolean {
    const { ws, buffer, activeConnection, log } = params;
    const asBytes = asUint8Array(buffer);
    if (!asBytes) {
      return false;
    }
    const decodedFrame = decodeBinaryFrame(asBytes);
    if (!decodedFrame) {
      return false;
    }
    if (!activeConnection) {
      this.incrementRuntimeCounter("binaryBeforeHelloRejected");
      log.warn("Rejected binary frame before hello");
      this.clearPendingConnection(ws);
      try {
        ws.close(WS_CLOSE_INVALID_HELLO, "Session message before hello");
      } catch {
        // ignore close errors
      }
      return true;
    }
    void Promise.resolve(activeConnection.session.handleBinaryFrame(decodedFrame, ws)).catch(
      (error: unknown) => {
        this.handleRawMessageError({
          ws,
          data: buffer,
          error,
          log: activeConnection.connectionLogger,
        });
      },
    );
    return true;
  }

  private handlePendingConnectionMessage(params: {
    ws: WebSocketLike;
    message: WSInboundMessage;
    pendingConnection: PendingConnection;
  }): void {
    const { ws, message, pendingConnection } = params;
    if (message.type === "hello" && !pendingConnection.authenticating) {
      void this.handleHelloSafely({
        ws,
        message,
        pending: pendingConnection,
      });
      return;
    }

    pendingConnection.connectionLogger.warn(
      {
        messageType: message.type,
      },
      "Rejected pending message before hello",
    );
    this.incrementRuntimeCounter("pendingMessageRejectedBeforeHello");
    this.clearPendingConnection(ws);
    try {
      ws.close(WS_CLOSE_INVALID_HELLO, "Session message before hello");
    } catch {
      // ignore close errors
    }
  }

  // oxlint-disable-next-line complexity -- one flat dispatch over frame kinds (checked, compressed, binary, JSON)
  private handleRawMessage(
    ws: WebSocketLike,
    data: Buffer | ArrayBuffer | Buffer[] | string,
  ): void {
    if (
      this.connectionLifecycle === "stopping" ||
      (this.connectionLifecycle === "starting" && !this.pluginSocketIds.has(ws))
    ) {
      return;
    }

    this.applicationSocketLease.renew(ws);

    const activeConnection = this.sessions.get(ws);
    const pendingConnection = this.pendingConnections.get(ws);
    const log =
      activeConnection?.connectionLogger ?? pendingConnection?.connectionLogger ?? this.logger;

    try {
      const buffer = bufferFromWsData(data);
      if (buffer.length > 0 && buffer[0] === CompressionResetOpcode && activeConnection) {
        this.handleCompressionReset(ws, new Uint8Array(buffer), log);
        return;
      }
      if (buffer.length > 0 && buffer[0] === CheckedJsonOpcode && activeConnection) {
        const text = this.decodeUplinkFrame(ws, new Uint8Array(buffer), log);
        if (text !== null) this.handleRawMessage(ws, text);
        return;
      }
      const binaryHandled = this.maybeHandleBinaryFrame({
        ws,
        buffer,
        activeConnection,
        log,
      });
      if (binaryHandled) {
        return;
      }

      const parsed = JSON.parse(buffer.toString());
      const parsedMessage = WSInboundMessageSchema.safeParse(parsed);
      if (!parsedMessage.success) {
        this.handleInvalidInboundMessage({
          ws,
          parsed,
          parsedMessage,
          pendingConnection,
          activeConnection,
          log,
        });
        return;
      }

      const message = parsedMessage.data;
      if (message.type === "hello" && message.cb !== undefined) {
        // Compact capabilities (HS1): the bits under the explicit map.
        message.capabilities = {
          ...decodeCompactCapabilities(message.cb),
          ...message.capabilities,
        } as typeof message.capabilities;
      }
      this.recordInboundMessageType(message.type);

      if (message.type === "ping" && activeConnection) {
        // A plugin socket is IPC to a child this daemon already supervises, not
        // an abandonable application socket.
        if (!this.pluginSocketIds.has(ws)) {
          this.applicationSocketLease.claim(ws);
        }
        this.sendPong(ws);
        return;
      }

      if (pendingConnection) {
        this.handlePendingConnectionMessage({
          ws,
          message,
          pendingConnection,
        });
        return;
      }

      if (message.type === "recording_state") {
        return;
      }

      if (!activeConnection) {
        this.incrementRuntimeCounter("missingConnectionForMessage");
        this.logger.error("No connection found for websocket");
        return;
      }

      if (message.type === "hello") {
        this.incrementRuntimeCounter("unexpectedHelloOnActiveConnection");
        activeConnection.connectionLogger.warn("Received hello on active connection");
        try {
          ws.close(WS_CLOSE_INVALID_HELLO, "Unexpected hello");
        } catch {
          // ignore close errors
        }
        return;
      }

      if (message.type === "session") {
        void this.dispatchSessionMessage(ws, activeConnection, message).catch((error: unknown) => {
          this.handleRawMessageError({ ws, data, error, log: activeConnection.connectionLogger });
        });
      }
    } catch (error) {
      this.handleRawMessageError({ ws, data, error, log });
    }
  }

  private async dispatchSessionMessage(
    ws: WebSocketLike,
    activeConnection: SessionConnection,
    message: Extract<WSInboundMessage, { type: "session" }>,
  ): Promise<void> {
    this.recordInboundSessionRequestType(message.message.type);
    const controlRpc = getControlRpcLogInfo(message.message);
    if (controlRpc) {
      const identity = this.socketIdentities.get(ws);
      let connectionFields: Record<string, unknown>;
      if (identity) {
        connectionFields = toConnectionLogFields(identity);
      } else {
        connectionFields = { clientId: activeConnection.clientId };
      }
      activeConnection.connectionLogger.warn(
        {
          ...connectionFields,
          ...controlRpc,
        },
        "ws_control_rpc_received",
      );
    }
    const startMs = performance.now();
    await activeConnection.session.handleMessage(message.message, ws);
    const durationMs = performance.now() - startMs;
    this.recordRequestLatency(message.message.type, durationMs);

    if (durationMs >= SLOW_REQUEST_THRESHOLD_MS) {
      activeConnection.connectionLogger.warn(
        {
          requestType: message.message.type,
          durationMs: Math.round(durationMs),
          inflightRequests: activeConnection.session.getRuntimeMetrics().inflightRequests,
        },
        "ws_slow_request",
      );
    }
  }

  private handleRawMessageError(params: {
    ws: WebSocketLike;
    data: Buffer | ArrayBuffer | Buffer[] | string;
    error: unknown;
    log: pino.Logger;
  }): void {
    const { ws, data, error, log } = params;
    const err = error instanceof Error ? error : new Error(String(error));
    // Inbound frames can contain hello.auth.password or session secrets.
    log.error({ errorName: err.name }, "Failed to parse/handle message");

    if (this.pendingConnections.has(ws)) {
      this.clearPendingConnection(ws);
      try {
        ws.close(WS_CLOSE_INVALID_HELLO, "Invalid hello");
      } catch {
        // ignore close errors
      }
      return;
    }

    const requestInfo = extractRequestInfoFromUnknownWsInbound(
      this.decodeRawMessagePayloadForError(data),
    );
    this.sessions.get(ws)?.session.delivery.protocolFailure(ws, {
      ...requestInfo,
      error: `Invalid message: ${err.message}`,
      code: "invalid_message",
    });
  }

  private decodeRawMessagePayloadForError(data: Buffer | ArrayBuffer | Buffer[] | string): unknown {
    try {
      return JSON.parse(bufferFromWsData(data).toString());
    } catch {
      return null;
    }
  }

  private incrementRuntimeCounter(counter: keyof WebSocketRuntimeCounters): void {
    this.runtimeMetrics.incrementCounter(counter);
  }

  private recordInboundMessageType(type: string): void {
    this.runtimeMetrics.recordInboundMessage(type);
  }

  private recordInboundSessionRequestType(type: string): void {
    this.runtimeMetrics.recordInboundSessionRequest(type);
  }

  private recordRequestLatency(type: string, durationMs: number): void {
    this.runtimeMetrics.recordRequestLatency(type, durationMs);
  }

  private collectSessionRuntimeMetrics(): WebSocketRuntimeMetrics {
    const uniqueConnections = new Set<SessionConnection>(this.externalSessionsByKey.values());
    let terminalDirectorySubscriptionCount = 0;
    let terminalSubscriptionCount = 0;
    let workspaceGitWatchedDirectoryCount = 0;
    let workspaceGitWorkspaceRecordCount = 0;
    let workspaceGitSubscriptionCount = 0;
    let inflightRequests = 0;
    let peakInflightRequests = 0;

    for (const connection of uniqueConnections) {
      const sessionMetrics = connection.session.getRuntimeMetrics();
      terminalDirectorySubscriptionCount += sessionMetrics.terminalDirectorySubscriptionCount;
      terminalSubscriptionCount += sessionMetrics.terminalSubscriptionCount;
      workspaceGitWatchedDirectoryCount += sessionMetrics.workspaceGitWatchedDirectoryCount;
      workspaceGitWorkspaceRecordCount += sessionMetrics.workspaceGitWorkspaceRecordCount;
      workspaceGitSubscriptionCount += sessionMetrics.workspaceGitSubscriptionCount;
      inflightRequests += sessionMetrics.inflightRequests;
      peakInflightRequests = Math.max(peakInflightRequests, sessionMetrics.peakInflightRequests);
      connection.session.resetPeakInflight();
    }

    return {
      ...this.checkoutDiffManager.getMetrics(),
      terminalDirectorySubscriptionCount,
      terminalSubscriptionCount,
      workspaceGitWatchedDirectoryCount,
      workspaceGitWorkspaceRecordCount,
      workspaceGitSubscriptionCount,
      inflightRequests,
      peakInflightRequests,
    };
  }

  private flushRuntimeMetrics(options?: { final?: boolean }): void {
    const runtimeMetrics = this.runtimeMetrics.snapshotAndReset();
    const activeConnections = new Set<SessionConnection>(this.sessions.values()).size;
    const activeSockets = this.sessions.size;
    const pendingConnections = this.pendingConnections.size;
    const reconnectGraceSessions = [...this.externalSessionsByKey.values()].filter(
      (connection) =>
        connection.sockets.size === 0 && connection.externalDisconnectCleanupTimeout !== null,
    ).length;
    const sessionMetrics = this.collectSessionRuntimeMetrics();
    const agentSnapshot = this.agentManager.getMetricsSnapshot();
    const gitCommandMetrics = snapshotGitCommandRuntimeMetrics();
    const loggedMetrics = {
      windowMs: runtimeMetrics.windowMs,
      final: Boolean(options?.final),
      sessions: {
        activeConnections,
        externalSessionKeys: this.externalSessionsByKey.size,
        reconnectGraceSessions,
      },
      sockets: {
        activeSockets,
        pendingConnections,
      },
      counters: runtimeMetrics.counters,
      inboundMessageTypesTop: runtimeMetrics.inboundMessageTypesTop,
      inboundSessionRequestTypesTop: runtimeMetrics.inboundSessionRequestTypesTop,
      outboundMessageTypesTop: runtimeMetrics.outboundMessageTypesTop,
      outboundSessionMessageTypesTop: runtimeMetrics.outboundSessionMessageTypesTop,
      outboundAgentStreamTypesTop: runtimeMetrics.outboundAgentStreamTypesTop,
      outboundAgentStreamAgentsTop: runtimeMetrics.outboundAgentStreamAgentsTop,
      outboundBinaryFrameTypesTop: runtimeMetrics.outboundBinaryFrameTypesTop,
      bufferedAmount: runtimeMetrics.bufferedAmount,
      eventLoopDelay: this.snapshotEventLoopDelay(),
      uptimeSeconds: getProcessUptimeSeconds(),
      memory: getProcessMemoryDiagnostics(),
      runtime: sessionMetrics,
      latency: runtimeMetrics.latency,
      agents: agentSnapshot,
      git: {
        commands: gitCommandMetrics,
        workspaceService: this.workspaceGitService.getMetrics(),
      },
    } satisfies WebSocketRuntimeMetricsLogPayload;

    this.lastRuntimeMetricsSnapshot = {
      collectedAt: new Date().toISOString(),
      ...loggedMetrics,
    };
    this.logger.info(loggedMetrics, "ws_runtime_metrics");
  }

  private getClientActivityState(session: Session, source: object): ClientPresenceState {
    const activity = session.getClientActivity(source);
    if (!activity) {
      return {
        appVisible: false,
        focusedAgentId: null,
        focusedTerminalId: null,
        lastActivityAtMs: null,
      };
    }

    return {
      appVisible: activity.appVisible,
      focusedAgentId: activity.focusedAgentId,
      focusedTerminalId: activity.focusedTerminalId,
      lastActivityAtMs: activity.lastActivityAt.getTime(),
    };
  }

  /** The push and in-app notification title's sender (agent-sender-name.ts); null keeps the generic title. */
  private async resolveAttentionSenderName(
    agentId: string,
    agent: ManagedAgent,
  ): Promise<string | null> {
    try {
      const stored = await this.agentStorage.get(agentId);
      return await resolveAgentSenderName({ agent, storedTitle: stored?.title ?? null });
    } catch (err) {
      this.logger.warn({ err, agentId }, "Failed to resolve notification sender name");
      return null;
    }
  }

  private async broadcastAgentAttention(params: {
    agentId: string;
    provider: AgentProvider;
    reason: "finished" | "error" | "permission";
  }): Promise<void> {
    const agent = this.agentManager.getAgent(params.agentId);
    if (!agent?.workspaceId) {
      return;
    }
    const clientEntries: Array<{
      ws: WebSocketLike;
      state: ClientPresenceState;
    }> = [];

    for (const [ws, connection] of this.sessions) {
      if (
        connection.session.delivery.isModern(ws)
          ? !connection.session.wantsSourceEvent(ws, "agent_attention_required")
          : !(await connection.session.subscribesToAgent(agent, ws))
      )
        continue;
      clientEntries.push({
        ws,
        state: this.getClientActivityState(connection.session, ws),
      });
    }

    const notificationEntries = clientEntries.filter(({ ws }) =>
      this.sessions.get(ws)?.session.wantsSourceNotification(ws, "agent_attention_required"),
    );
    const allStates = notificationEntries.map((e) => e.state);
    const nowMs = Date.now();
    const assistantMessage = await this.agentManager.getLastAssistantMessage(params.agentId);
    const notification = buildAgentAttentionNotificationPayload({
      reason: params.reason,
      serverId: this.serverId,
      workspaceId: agent.workspaceId,
      agentId: params.agentId,
      senderName: await this.resolveAttentionSenderName(params.agentId, agent),
      assistantMessage,
      permissionRequest: findLatestPermissionRequest(agent.pendingPermissions),
    });

    const plan = computeNotificationPlan({
      allStates,
      focusTarget: { kind: "agent", id: params.agentId },
      pushEligible: isPushEligibleAttentionReason(params.reason),
      nowMs,
    });

    if (plan.shouldPush) {
      void this.notifier
        .notify({
          source: "daemon",
          sender: params.agentId,
          urgency: "attention",
          title: notification.title,
          body: notification.body,
          data: { ...notification.data },
        })
        .catch((err) => {
          this.logger.warn({ err, agentId: params.agentId }, "Failed to send push notification");
        });
    }

    for (const { ws } of clientEntries) {
      const shouldNotify =
        plan.inAppRecipientIndex !== null &&
        notificationEntries[plan.inAppRecipientIndex]?.ws === ws;
      const timestamp = new Date().toISOString();
      const connection = this.sessions.get(ws);
      const attentionPayload = {
        agentId: params.agentId,
        reason: params.reason,
        timestamp,
        shouldNotify,
        notification,
      };
      const message = wrapSessionMessage(
        connection?.session.delivery.isModern(ws) ||
          connection?.session.supportsForSource(CLIENT_CAPS.selectiveAgentTimeline, ws)
          ? {
              type: "agent_attention_required",
              payload: attentionPayload,
            }
          : {
              type: "agent_stream",
              payload: {
                agentId: params.agentId,
                event: {
                  type: "attention_required",
                  provider: params.provider,
                  reason: params.reason,
                  timestamp,
                  shouldNotify,
                  notification,
                },
                timestamp,
              },
            },
      );

      if (message.type === "session" && this.sessions.get(ws)?.session.delivery.isModern(ws))
        this.sessions.get(ws)!.session.publishToSource(ws, message.message);
      else this.sendToClient(ws, message);
      this.pushNotifiedChat(ws, params.agentId);
    }
  }

  /**
   * priority_sync (B1c, design section 4.1): the chat that just notified is the next screen.
   * Its queued text moves up to lane 1, and a socket that does not follow its timeline gets the
   * last turn (short rows, tail of 20) unasked, on lane 1, so the reply is on the phone before the
   * tap. It arrives as a fetch_agent_timeline_response whose requestId starts with "push:".
   */
  private pushNotifiedChat(ws: WebSocketLike, agentId: string): void {
    const queue = this.priorityQueues.get(ws);
    const connection = this.sessions.get(ws);
    if (!queue || !connection) return;
    queue.promote(agentDomain(agentId), 1);
    if (connection.session.isTimelineSubscribed(agentId, ws)) return;
    const parsed = WSSessionInboundSchema.safeParse({
      type: "session",
      message: {
        type: "fetch_agent_timeline_request",
        agentId,
        requestId: `${NOTIFIED_PUSH_PREFIX}${randomUUID()}`,
        direction: "tail",
        limit: 20,
        projection: "projected",
        ifLoaded: true,
      },
    });
    if (!parsed.success) return;
    void this.dispatchSessionMessage(ws, connection, parsed.data).catch((error: unknown) => {
      connection.connectionLogger.warn({ err: error }, "notified_chat_push_failed");
    });
  }

  private async broadcastTerminalAttention(params: {
    terminalId: string;
    cwd: string;
    workspaceId?: string;
    terminalName: string;
    reason: TerminalAttentionReason;
  }): Promise<void> {
    const clientEntries: Array<{
      ws: WebSocketLike;
      state: ClientPresenceState;
    }> = [];

    for (const [ws, connection] of this.sessions) {
      if (
        connection.session.delivery.isModern(ws)
          ? !connection.session.wantsSourceEvent(ws, "terminal_attention_required")
          : !(await connection.session.subscribesToTerminalDirectory(
              {
                cwd: params.cwd,
                ...(params.workspaceId ? { workspaceId: params.workspaceId } : {}),
              },
              ws,
            ))
      ) {
        continue;
      }
      clientEntries.push({
        ws,
        state: this.getClientActivityState(connection.session, ws),
      });
    }

    const notificationEntries = clientEntries.filter(({ ws }) =>
      this.sessions.get(ws)?.session.wantsSourceNotification(ws, "terminal_attention_required"),
    );
    const allStates = notificationEntries.map((e) => e.state);
    const nowMs = Date.now();
    const workspaceId = params.workspaceId;

    const plan = computeNotificationPlan({
      allStates,
      focusTarget: { kind: "terminal", id: params.terminalId },
      pushEligible: true,
      nowMs,
    });

    const title = terminalAttentionTitle(params.reason);
    const body = params.terminalName;

    if (plan.shouldPush) {
      void this.notifier
        .notify({
          source: "daemon",
          sender: params.terminalId,
          urgency: "attention",
          title,
          body,
          data: {
            serverId: this.serverId,
            terminalId: params.terminalId,
            cwd: params.cwd,
            ...(workspaceId ? { workspaceId } : {}),
          },
        })
        .catch((err) => {
          this.logger.warn(
            { err, terminalId: params.terminalId },
            "Failed to send push notification",
          );
        });
    }

    for (const { ws } of clientEntries) {
      const shouldNotify =
        plan.inAppRecipientIndex !== null &&
        notificationEntries[plan.inAppRecipientIndex]?.ws === ws;
      const message = wrapSessionMessage({
        type: "terminal_attention_required",
        payload: {
          serverId: this.serverId,
          terminalId: params.terminalId,
          cwd: params.cwd,
          ...(workspaceId ? { workspaceId } : {}),
          reason: params.reason,
          title,
          body,
          shouldNotify,
        },
      });
      if (message.type === "session" && this.sessions.get(ws)?.session.delivery.isModern(ws))
        this.sessions.get(ws)!.session.publishToSource(ws, message.message);
      else this.sendToClient(ws, message);
    }
  }
}

interface SocketRequestMetadata {
  host?: string;
  origin?: string;
  userAgent?: string;
  remoteAddress?: string;
}

function createWebSocketConnectionIdentity(
  requestMetadata: SocketRequestMetadata,
  metadata: ExternalSocketMetadata | undefined,
): WebSocketConnectionIdentity {
  return {
    connectionId: `conn_${randomUUID().replaceAll("-", "")}`,
    transport: metadata?.transport ?? "direct",
    peer: resolveConnectionPeer(requestMetadata, metadata),
    browserOrigin: requestMetadata.origin !== undefined,
    ...(requestMetadata.host ? { host: requestMetadata.host } : {}),
    ...(requestMetadata.origin ? { origin: requestMetadata.origin } : {}),
    ...(requestMetadata.userAgent ? { userAgent: requestMetadata.userAgent } : {}),
    ...(requestMetadata.remoteAddress ? { remoteAddress: requestMetadata.remoteAddress } : {}),
    ...(metadata?.relayConnectionId ? { relayConnectionId: metadata.relayConnectionId } : {}),
    ...(metadata?.securityMode ? { securityMode: metadata.securityMode } : {}),
    ...(metadata?.hubDaemonId ? { hubDaemonId: metadata.hubDaemonId } : {}),
  };
}

/** A session token only works on the kind of path it was issued on (direct/relay, E2EE mode). */
function sessionTokenChannel(identity: WebSocketConnectionIdentity): string {
  return `${identity.transport}:${identity.securityMode ?? "none"}`;
}

function sessionConnectionKey(principalId: string, clientId: string): string {
  return JSON.stringify([principalId, clientId]);
}

function toConnectionLogFields(identity: WebSocketConnectionIdentity): Record<string, string> {
  return {
    connectionId: identity.connectionId,
    transport: identity.transport,
    peer: identity.peer,
    ...(identity.host ? { host: identity.host } : {}),
    ...(identity.origin ? { origin: identity.origin } : {}),
    ...(identity.userAgent ? { userAgent: identity.userAgent } : {}),
    ...(identity.remoteAddress ? { remoteAddress: identity.remoteAddress } : {}),
    ...(identity.relayConnectionId ? { relayConnectionId: identity.relayConnectionId } : {}),
    ...(identity.securityMode ? { securityMode: identity.securityMode } : {}),
    ...(identity.hubDaemonId ? { hubDaemonId: identity.hubDaemonId } : {}),
    ...(identity.clientId ? { clientId: identity.clientId } : {}),
    ...(identity.sessionId ? { sessionId: identity.sessionId } : {}),
    ...(identity.appVersion ? { appVersion: identity.appVersion } : {}),
  };
}

function resolveConnectionPeer(
  requestMetadata: SocketRequestMetadata,
  metadata: ExternalSocketMetadata | undefined,
): WebSocketConnectionIdentity["peer"] {
  if (metadata !== undefined) return "external";
  if (!requestMetadata.remoteAddress) return "local_ipc";
  return isLoopbackAddress(requestMetadata.remoteAddress) ? "loopback" : "external";
}

function sudoAskerCheckFor(config: WebSocketServerConfig): SudoAskerChecker {
  return config.sudoAskerCheck ?? createSudoAskerChecker();
}

/** The upgrade request's TCP ports (none on a Unix socket or an in-process connection). */
function extractTcpPorts(request: unknown): SudoAskerConnection | null {
  const socket = (request as { socket?: { localPort?: unknown; remotePort?: unknown } } | null)
    ?.socket;
  const { localPort, remotePort } = socket ?? {};
  return typeof localPort === "number" && typeof remotePort === "number"
    ? { localPort, remotePort }
    : null;
}

function extractSocketRequestMetadata(request: unknown): SocketRequestMetadata {
  if (!request || typeof request !== "object") {
    return {};
  }

  const record = request as {
    headers?: {
      host?: unknown;
      origin?: unknown;
      "user-agent"?: unknown;
    };
    url?: unknown;
    socket?: {
      remoteAddress?: unknown;
    };
  };

  const host = typeof record.headers?.host === "string" ? record.headers.host : undefined;
  const origin = typeof record.headers?.origin === "string" ? record.headers.origin : undefined;
  const userAgent =
    typeof record.headers?.["user-agent"] === "string" ? record.headers["user-agent"] : undefined;
  const remoteAddress =
    typeof record.socket?.remoteAddress === "string" ? record.socket.remoteAddress : undefined;

  return {
    ...(host ? { host } : {}),
    ...(origin ? { origin } : {}),
    ...(userAgent ? { userAgent } : {}),
    ...(remoteAddress ? { remoteAddress } : {}),
  };
}

interface HostAuthority {
  hostname: string;
  port: string | null;
}

function stripIpv6Brackets(hostname: string): string {
  return hostname.startsWith("[") && hostname.endsWith("]") ? hostname.slice(1, -1) : hostname;
}

function parseHostAuthority(host: string): HostAuthority | null {
  const trimmed = host.trim();
  if (!trimmed) {
    return null;
  }

  if (trimmed.startsWith("[")) {
    const end = trimmed.indexOf("]");
    if (end === -1) {
      return null;
    }
    const hostname = stripIpv6Brackets(trimmed.slice(0, end + 1)).toLowerCase();
    const rest = trimmed.slice(end + 1);
    if (!rest) {
      return { hostname, port: null };
    }
    if (!rest.startsWith(":")) {
      return null;
    }
    const port = rest.slice(1);
    return port ? { hostname, port } : null;
  }

  const firstColon = trimmed.indexOf(":");
  if (firstColon === -1) {
    return { hostname: trimmed.toLowerCase(), port: null };
  }
  if (trimmed.indexOf(":", firstColon + 1) !== -1) {
    return { hostname: trimmed.toLowerCase(), port: null };
  }
  const hostname = trimmed.slice(0, firstColon).toLowerCase();
  const port = trimmed.slice(firstColon + 1);
  return hostname && port ? { hostname, port } : null;
}

function defaultPortForOriginProtocol(protocol: string): string | null {
  if (protocol === "http:") {
    return "80";
  }
  if (protocol === "https:") {
    return "443";
  }
  return null;
}

function isLoopbackAlias(hostname: string): boolean {
  const normalized = stripIpv6Brackets(hostname).toLowerCase();
  if (normalized === "localhost" || normalized.endsWith(".localhost")) {
    return true;
  }
  if (normalized === "::1" || normalized === "0:0:0:0:0:0:0:1") {
    return true;
  }
  return /^127(?:\.\d{1,3}){3}$/.test(normalized);
}

export function isWebSocketSameOrigin(
  origin: string | undefined,
  requestHost: string | null,
): boolean {
  if (!origin || !requestHost) {
    return false;
  }

  if (origin === `http://${requestHost}` || origin === `https://${requestHost}`) {
    return true;
  }

  let originUrl: URL;
  try {
    originUrl = new URL(origin);
  } catch {
    return false;
  }
  const originPort = originUrl.port || defaultPortForOriginProtocol(originUrl.protocol);
  if (!originPort) {
    return false;
  }

  const requestAuthority = parseHostAuthority(requestHost);
  if (!requestAuthority) {
    return false;
  }
  const requestPort = requestAuthority.port || defaultPortForOriginProtocol(originUrl.protocol);
  if (originPort !== requestPort) {
    return false;
  }

  return isLoopbackAlias(originUrl.hostname) && isLoopbackAlias(requestAuthority.hostname);
}

/**
 * Direct E2EE upgrade: select the msg1-carrier marker when the client offered it with a
 * carrier (the daemon then answers e2ee_ready first), else the plain E2EE subprotocol
 * (client sends msg1 in-band). A malformed carrier is still selected so it fails the
 * handshake instead of silently falling back.
 */
function selectDirectE2eeProtocol(protocols: Set<string>): string {
  if (
    protocols.has(UPGRADE_CARRIER_ACCEPTED_SUBPROTOCOL) &&
    readUpgradeCarrier(protocols) !== null
  ) {
    return UPGRADE_CARRIER_ACCEPTED_SUBPROTOCOL;
  }
  return DIRECT_E2EE_SUBPROTOCOL;
}

function offeredWebSocketProtocols(request: IncomingMessage): string[] {
  const header = request.headers["sec-websocket-protocol"];
  if (typeof header !== "string") return [];
  return header
    .split(",")
    .map((value) => value.trim())
    .filter((value) => value.length > 0);
}

function selectWebSocketProtocol(
  protocols: Set<string>,
  password: string | undefined,
): string | false {
  if (!password) {
    return protocols.values().next().value ?? false;
  }

  for (const protocol of protocols) {
    const token = extractWsBearerToken(protocol);
    if (token !== null) {
      return protocol;
    }
  }

  return false;
}

function stringifyCloseReason(reason: unknown): string | null {
  if (typeof reason === "string") {
    return reason.length > 0 ? reason : null;
  }
  if (Buffer.isBuffer(reason)) {
    const text = reason.toString();
    return text.length > 0 ? text : null;
  }
  if (reason == null) {
    return null;
  }
  const text = String(reason);
  return text.length > 0 ? text : null;
}

function getControlRpcLogInfo(
  message: Extract<WSInboundMessage, { type: "session" }>["message"],
): { requestType: string; requestId: string; reason?: string } | null {
  if (message.type === "shutdown_server_request") {
    return {
      requestType: message.type,
      requestId: message.requestId,
      reason: CLIENT_SHUTDOWN_RPC_REASON,
    };
  }
  if (message.type === "restart_server_request") {
    const reason = normalizeClientRestartRpcReason(message.reason);
    return {
      requestType: message.type,
      requestId: message.requestId,
      reason,
    };
  }
  if (message.type === "daemon.update.request") {
    return {
      requestType: message.type,
      requestId: message.requestId,
      reason: "daemon_update",
    };
  }
  return null;
}

function extractRequestInfoFromUnknownWsInbound(
  payload: unknown,
): { requestId: string; requestType?: string } | null {
  if (!payload || typeof payload !== "object") {
    return null;
  }

  const record = payload as {
    type?: unknown;
    requestId?: unknown;
    message?: unknown;
  };

  // Session-wrapped messages
  if (record.type === "session" && record.message && typeof record.message === "object") {
    const msg = record.message as { requestId?: unknown; type?: unknown };
    if (typeof msg.requestId === "string") {
      return {
        requestId: msg.requestId,
        ...(typeof msg.type === "string" ? { requestType: msg.type } : {}),
      };
    }
  }

  // Non-session messages (future-proof)
  if (typeof record.requestId === "string") {
    return {
      requestId: record.requestId,
      ...(typeof record.type === "string" ? { requestType: record.type } : {}),
    };
  }

  return null;
}
