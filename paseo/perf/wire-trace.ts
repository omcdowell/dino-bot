// Reconnect wire trace for the perf freeze suite: the real client and daemon secure channels
// (Noise NK, protected mode) joined by an in-memory transport that counts frames, bytes and
// round trips, carrying a hello, server_info, fetch_agents_request and a 200-agent
// fetch_agents_response. Uplink frames go through the client's real CheckedJsonFrameEncoder
// (0x21 deflate) and the snapshot through the daemon's real CompactV2 + ZstdJsonFrameCompressor
// (0x24), as websocket-server.ts does for a cv2 + zstd socket.
//
// What it does NOT include: TCP/IP headers, TLS, retransmits and the WebSocket upgrade bytes (the
// network lab, test/lab, measures those on a real link). The upgrade round trip is counted.
// Every number here depends only on the code and the fixture, so it is gated at x1.00.
import { encodeCompactV2 } from "../packages/protocol/src/compact-v2";
import {
  CheckedJsonFrameDecoder,
  CheckedJsonFrameEncoder,
} from "../packages/protocol/src/binary-frames/compressed-json";
import { ZstdJsonFrameCompressor } from "../packages/protocol/src/binary-frames/compressed-json-node";
import {
  openClientSecureChannel,
  openDaemonSecureChannel,
  prepareClientSecureHandshake,
  UPGRADE_CARRIER_MSG1_PREFIX,
  type SecureChannel,
} from "../packages/relay/src/secure-channel";
import { exportPublicKey, generateKeyPair } from "../packages/relay/src/crypto";
import type { Transport } from "../packages/relay/src/encrypted-channel";
import { makeFetchAgentsResponse } from "./fixtures";

export interface WireTrace {
  roundTrips: number;
  upFrames: number;
  downFrames: number;
  upBytes: number;
  downBytes: number;
  snapshotFrameBytes: number;
}

const wireLen = (data: string | ArrayBuffer) =>
  typeof data === "string" ? Buffer.byteLength(data, "utf8") : data.byteLength;

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
}

/**
 * mode "inband": Noise msg1 goes in-band after the upgrade (older clients, carrier ignored).
 * mode "carrier": msg1 rides in the WebSocket upgrade's subprotocol list (counted in upBytes).
 */
export async function runReconnectTrace(mode: "inband" | "carrier"): Promise<WireTrace> {
  const daemonKeyPair = generateKeyPair();
  const daemonPublicKeyB64 = exportPublicKey(daemonKeyPair.publicKey);
  const snapshot = makeFetchAgentsResponse(200);
  const t: WireTrace = {
    roundTrips: 1, // the WebSocket upgrade
    upFrames: 0,
    downFrames: 0,
    upBytes: 0,
    downBytes: 0,
    snapshotFrameBytes: 0,
  };
  let awaitingReply = false;

  const daemonTransport: Transport = {
    send: async (data) => {
      t.downFrames += 1;
      t.downBytes += wireLen(data);
      if (awaitingReply) {
        t.roundTrips += 1;
        awaitingReply = false;
      }
      queueMicrotask(() =>
        clientTransport.onmessage?.({ data, isBinary: typeof data !== "string" }),
      );
    },
    close: () => {},
    onmessage: null,
    onclose: null,
    onerror: null,
  };
  const clientTransport: Transport = {
    send: async (data) => {
      t.upFrames += 1;
      t.upBytes += wireLen(data);
      awaitingReply = true;
      queueMicrotask(() =>
        daemonTransport.onmessage?.({ data, isBinary: typeof data !== "string" }),
      );
    },
    close: () => {},
    onmessage: null,
    onclose: null,
    onerror: null,
  };

  let received = 0;
  let prepared: ReturnType<typeof prepareClientSecureHandshake> | undefined;
  let carriedMsg1: string | undefined;
  if (mode === "carrier") {
    prepared = prepareClientSecureHandshake(daemonPublicKeyB64);
    const proto = prepared.upgradeProtocols.find((p) => p.startsWith(UPGRADE_CARRIER_MSG1_PREFIX));
    if (!proto) throw new Error("no msg1 carrier subprotocol");
    carriedMsg1 = proto.slice(UPGRADE_CARRIER_MSG1_PREFIX.length);
    t.upBytes += Buffer.byteLength(proto, "utf8");
  }

  const uplink = new CheckedJsonFrameEncoder();
  const uplinkDecoder = new CheckedJsonFrameDecoder();
  const decodeUp = (data: string | ArrayBuffer): unknown => {
    if (typeof data === "string") return JSON.parse(data);
    const r = uplinkDecoder.decode(new Uint8Array(data));
    if (r.kind !== "message") throw new Error(`uplink frame not decoded: ${r.kind}`);
    return JSON.parse(r.text);
  };
  const downlink = new ZstdJsonFrameCompressor();
  const compactState = { knownFeaturesHash: null };
  let daemonChannel!: SecureChannel;
  let clientChannel!: SecureChannel;
  let finish!: () => void;
  const done = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const sendUp = (msg: unknown) => {
    const frame = uplink.encode(JSON.stringify(msg));
    return clientChannel.send(typeof frame === "string" ? frame : toArrayBuffer(frame));
  };
  const sendDown = async (msg: unknown, onBytes?: (bytes: number) => void) => {
    const frame = toArrayBuffer(await downlink.compress(JSON.stringify(msg)));
    onBytes?.(daemonChannel.outboundWireByteLength(frame));
    await daemonChannel.send(frame);
  };

  const daemonPromise = openDaemonSecureChannel(daemonTransport, {
    daemonKeyPair,
    minimumMode: "protected",
    ...(carriedMsg1 ? { carriedMsg1 } : {}),
    events: {
      onmessage: async (data) => {
        const msg = decodeUp(data) as { type: string; message?: { type: string } };
        if (msg.type === "hello") {
          await sendDown({
            type: "session",
            message: {
              type: "status",
              payload: { status: "server_info", serverId: "srv-perf", cv2: 1 },
            },
          });
        } else if (msg.message?.type === "fetch_agents_request") {
          const compact = encodeCompactV2(snapshot, {
            state: compactState,
            hashFeatures: (f) => JSON.stringify(f),
          });
          await sendDown(compact, (bytes) => {
            t.snapshotFrameBytes = bytes;
          });
        }
      },
    },
  });
  const clientPromise = openClientSecureChannel(clientTransport, {
    daemonPublicKeyB64,
    minimumMode: "protected",
    ...(prepared ? { prepared, carrier: "accepted" as const } : {}),
    events: {
      onmessage: async () => {
        // Frames arrive in order: server_info, then the snapshot.
        received += 1;
        if (received === 1) {
          await sendUp({
            type: "session",
            message: { type: "fetch_agents_request", requestId: "req-1" },
          });
        } else {
          finish();
        }
      },
    },
  });
  [daemonChannel, clientChannel] = await Promise.all([daemonPromise, clientPromise]);
  await sendUp({ type: "hello", protocolVersion: 1, clientId: "perf-client" });
  await done;
  clientChannel.close();
  daemonChannel.close();
  downlink.dispose();
  return t;
}
