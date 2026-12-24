// server/cc/sdk-types.ts declares the Claude Agent SDK shapes the SDK runtime uses (the plugin compiler cannot follow
// the SDK's own .d.ts). These assignments fail `npm run typecheck` when they no longer fit the SDK's types.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Options, PermissionResult, SDKRateLimitInfo, SDKUserMessage, query } from "@anthropic-ai/claude-agent-sdk";
import type { ClaudeSdk, SdkBlocksMessage, SdkMessage, SdkOptions, SdkPermissionResult, SdkUserMessage } from "../server/cc/sdk-types";
import { CLAUDE_SDK_PACKAGE, CLAUDE_SDK_VERSION } from "../server/cc/sdk-load";

// Each local shape where the SDK's is wanted, and back where the runtime reads one.
export function fit(o: SdkOptions, u: SdkUserMessage, b: SdkBlocksMessage, p: SdkPermissionResult, sp: PermissionResult, r: SDKRateLimitInfo, q: typeof query) {
  const options: Options = o;
  const message: SDKUserMessage = u;
  const blocks: SDKUserMessage = b;
  const result: PermissionResult = p;
  const back: SdkPermissionResult = sp.behavior === "allow" ? { behavior: "allow", updatedInput: sp.updatedInput } : { behavior: "deny", message: sp.message };
  const info: NonNullable<SdkMessage["rate_limit_info"]> = r;
  const sdk: ClaudeSdk = { query: q };
  return [options, message, blocks, result, back, info, sdk];
}

describe("Claude Agent SDK types", () => {
  it("the local shapes fit the SDK's (typecheck), and the version loaded is the one built against", () => {
    assert.equal(typeof fit, "function");
    const pkg = JSON.parse(readFileSync(join(import.meta.dirname, "..", "package.json"), "utf8"));
    assert.equal(pkg.devDependencies[CLAUDE_SDK_PACKAGE], CLAUDE_SDK_VERSION);
    const installed = JSON.parse(readFileSync(join(import.meta.dirname, "..", "node_modules", CLAUDE_SDK_PACKAGE, "package.json"), "utf8"));
    assert.equal(installed.version, CLAUDE_SDK_VERSION);
  });
});
