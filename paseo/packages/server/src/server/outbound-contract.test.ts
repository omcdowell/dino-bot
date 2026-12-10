import { describe, expect, it } from "vitest";
import type { WSOutboundMessage } from "@getpaseo/protocol/messages";
import { checkOutboundContract, OutboundContractError } from "./outbound-contract.js";

describe("checkOutboundContract", () => {
  it("passes a message that matches WSOutboundMessageSchema", () => {
    expect(() => checkOutboundContract({ type: "pong" } as WSOutboundMessage)).not.toThrow();
  });

  it("throws, naming the inner type, when a session message breaks its schema", () => {
    const broken = {
      type: "session",
      message: { type: "status", payload: 42 },
    } as unknown as WSOutboundMessage;
    expect(() => checkOutboundContract(broken)).toThrow(OutboundContractError);
    expect(() => checkOutboundContract(broken)).toThrow(/outbound status does not match/);
  });
});
