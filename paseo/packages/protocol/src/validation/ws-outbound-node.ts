import { WSOutboundMessageSchema } from "../messages.js";
import type { WSOutboundValidationResult } from "./ws-outbound.js";

// Node resolves "@getpaseo/protocol/validation/ws-outbound" here (package.json "node" condition):
// the daemon's plugin clients, the plugin process and the CLI keep the full zod parse, which V8's
// JIT runs fast enough. The phone and web bundles resolve ./ws-outbound.ts, the envelope check.
export function validateWSOutboundMessage(input: unknown, _bytes = 0): WSOutboundValidationResult {
  const result = WSOutboundMessageSchema.safeParse(input);
  return result.success ? result : { success: false, error: { message: result.error.message } };
}
