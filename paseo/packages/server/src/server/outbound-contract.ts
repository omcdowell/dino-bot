import { WSOutboundMessageSchema, type WSOutboundMessage } from "@getpaseo/protocol/messages";

/**
 * Contract C1, daemon side: the phone checks only the envelope of what the daemon sends (R6), so
 * the server test suite checks every message the daemon sends against WSOutboundMessageSchema.
 * Off in production: the daemon builds these messages from typed code.
 */
const enabled = process.env.VITEST === "true" || process.env.PASEO_OUTBOUND_CONTRACT === "1";

export class OutboundContractError extends Error {
  constructor(
    public readonly messageType: string,
    detail: string,
  ) {
    super(`outbound ${messageType} does not match WSOutboundMessageSchema: ${detail}`);
    this.name = "OutboundContractError";
  }
}

export function checkOutboundContract(message: WSOutboundMessage): void {
  if (!enabled) return;
  const result = WSOutboundMessageSchema.safeParse(message);
  if (result.success) return;
  const type = message.type === "session" ? message.message.type : message.type;
  throw new OutboundContractError(type, result.error.message);
}
