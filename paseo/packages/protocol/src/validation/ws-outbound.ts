import {
  SessionOutboundMessageSchema,
  WSHelloRejectedMessageSchema,
  WSSessionTokenMessageSchema,
  type WSOutboundMessage,
} from "../messages.js";
import { MAX_WS_FRAME_BYTES } from "../ws-frame-limit.js";
import { defaultsFiller } from "./outbound-defaults.js";

export type WSOutboundValidationResult =
  | { success: true; data: WSOutboundMessage }
  | { success: false; error: { message: string } };

/**
 * The phone and web check of a daemon message: the envelope only (R6, Q4). Type known to this
 * build, size within the frame limit, and the schema's defaults filled in. Deep shape checks live
 * on the daemon side: it validates everything from the phone, and the server test suite checks every
 * message it sends against WSOutboundMessageSchema (contract C1, websocket-server outbound check).
 * Node resolves ./ws-outbound-node.ts instead, which keeps the full zod parse.
 *
 * hello.rejected and session.token are tiny and steer authentication, so they keep the full parse.
 */
export function validateWSOutboundMessage(input: unknown, bytes = 0): WSOutboundValidationResult {
  if (bytes > MAX_WS_FRAME_BYTES) return fail(`message of ${bytes} bytes is over the frame limit`);
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    return fail("message is not an object");
  }
  const envelope = input as { type?: unknown; message?: unknown };
  switch (envelope.type) {
    case "pong":
      return { success: true, data: { type: "pong" } };
    case "hello.rejected":
      return fullParse(WSHelloRejectedMessageSchema.safeParse(input));
    case "session.token":
      return fullParse(WSSessionTokenMessageSchema.safeParse(input));
    case "session":
      return checkSessionMessage(envelope.message, input);
    default:
      return fail(`unknown envelope type ${String(envelope.type)}`);
  }
}

function checkSessionMessage(message: unknown, input: object): WSOutboundValidationResult {
  if (typeof message !== "object" || message === null || Array.isArray(message)) {
    return fail("session message is not an object");
  }
  const type = (message as { type?: unknown }).type;
  if (typeof type !== "string") return fail("session message has no type");
  const branch = sessionBranches().get(type);
  // A type this build does not know (a newer daemon): drop it, as the full parse did.
  if (branch === undefined) return fail(`unknown session message type ${type}`);
  if (branch) branch(message);
  return { success: true, data: input as WSOutboundMessage };
}

let branchesByType: Map<string, ((value: unknown) => unknown) | null> | null = null;

/** Session message type → its defaults filler (null when the type has no defaults). */
export function sessionBranches(): Map<string, ((value: unknown) => unknown) | null> {
  if (branchesByType) return branchesByType;
  const map = new Map<string, ((value: unknown) => unknown) | null>();
  for (const option of SessionOutboundMessageSchema.options) {
    map.set(option.shape.type.value, defaultsFiller(option));
  }
  branchesByType = map;
  return map;
}

function fullParse(
  result: { success: true; data: WSOutboundMessage } | { success: false; error: Error },
): WSOutboundValidationResult {
  return result.success ? result : fail(result.error.message);
}

function fail(message: string): WSOutboundValidationResult {
  return { success: false, error: { message } };
}
