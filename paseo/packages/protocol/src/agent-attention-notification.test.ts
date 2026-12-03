import { describe, expect, it } from "vitest";
import {
  buildAgentAttentionNotificationPayload,
  findLatestAssistantMessageFromTimeline,
  findLatestPermissionRequest,
} from "./agent-attention-notification.js";

describe("buildAgentAttentionNotificationPayload", () => {
  it("carries the workspace needed to open a cold agent destination", () => {
    const payload = buildAgentAttentionNotificationPayload({
      reason: "finished",
      serverId: "srv-1",
      workspaceId: "workspace-1",
      agentId: "agent-1",
    });

    expect(payload.data).toEqual({
      serverId: "srv-1",
      workspaceId: "workspace-1",
      agentId: "agent-1",
      reason: "finished",
    });
  });

  it("builds finished notifications from markdown assistant text", () => {
    const payload = buildAgentAttentionNotificationPayload({
      reason: "finished",
      serverId: "srv-1",
      workspaceId: "workspace-1",
      agentId: "agent-1",
      assistantMessage: "**Done**. Updated `README.md` and [link](https://example.com).",
    });

    expect(payload).toEqual({
      title: "Agent finished",
      body: "Done. Updated README.md and link.",
      data: {
        serverId: "srv-1",
        workspaceId: "workspace-1",
        agentId: "agent-1",
        reason: "finished",
      },
    });
  });

  it("builds permission notifications from request details", () => {
    const payload = buildAgentAttentionNotificationPayload({
      reason: "permission",
      serverId: "srv-2",
      workspaceId: "workspace-2",
      agentId: "agent-2",
      permissionRequest: {
        id: "perm-1",
        provider: "claude",
        name: "exec",
        kind: "tool",
        title: "**Approve command**",
        description: "Run `git push`",
      },
    });

    expect(payload).toEqual({
      title: "Agent needs permission",
      body: "Approve command - Run git push",
      data: {
        serverId: "srv-2",
        workspaceId: "workspace-2",
        agentId: "agent-2",
        reason: "permission",
      },
    });
  });

  it("uses error-specific defaults when reason is error", () => {
    const payload = buildAgentAttentionNotificationPayload({
      reason: "error",
      serverId: "srv-3",
      workspaceId: "workspace-3",
      agentId: "agent-3",
    });

    expect(payload).toEqual({
      title: "Agent needs attention",
      body: "Encountered an error.",
      data: {
        serverId: "srv-3",
        workspaceId: "workspace-3",
        agentId: "agent-3",
        reason: "error",
      },
    });
  });
});

describe("buildAgentAttentionNotificationPayload sender name", () => {
  const base = { serverId: "srv-1", workspaceId: "workspace-1", agentId: "agent-1" } as const;

  it("titles a finished reply with the sender's name, the reply as the body", () => {
    const payload = buildAgentAttentionNotificationPayload({
      ...base,
      reason: "finished",
      senderName: "Bitzer",
      assistantMessage: "Walked the sheep.",
    });

    expect([payload.title, payload.body]).toEqual(["Bitzer", "Walked the sheep."]);
  });

  it("keeps the reason for permission and error, after the name", () => {
    const titles = (["permission", "error"] as const).map(
      (reason) =>
        buildAgentAttentionNotificationPayload({
          ...base,
          reason,
          senderName: "Bitzer · Alarm Clock",
        }).title,
    );

    expect(titles).toEqual([
      "Bitzer · Alarm Clock needs permission",
      "Bitzer · Alarm Clock needs attention",
    ]);
  });

  it("keeps today's generic titles when no name exists", () => {
    const titles = (["finished", "permission", "error"] as const).map(
      (reason) =>
        buildAgentAttentionNotificationPayload({
          ...base,
          reason,
          senderName: reason === "error" ? "  " : null,
        }).title,
    );

    expect(titles).toEqual(["Agent finished", "Agent needs permission", "Agent needs attention"]);
  });

  it("does not let a very long name crowd out the reason", () => {
    const payload = buildAgentAttentionNotificationPayload({
      ...base,
      reason: "permission",
      senderName: "x".repeat(200),
    });

    expect(payload.title).toBe(`${"x".repeat(77)}... needs permission`);
  });
});

describe("findLatestAssistantMessageFromTimeline", () => {
  it("joins the latest contiguous assistant chunks", () => {
    expect(
      findLatestAssistantMessageFromTimeline([
        { type: "user_message", text: "start" },
        { type: "assistant_message", text: "Part " },
        { type: "assistant_message", text: "one" },
        { type: "reasoning", text: "thinking..." },
        { type: "assistant_message", text: "Done " },
        { type: "assistant_message", text: "now" },
      ]),
    ).toBe("Done now");
  });
});

describe("findLatestPermissionRequest", () => {
  it("returns the most recently inserted request", () => {
    const pending = new Map([
      ["first", { id: "first", provider: "claude", name: "a", kind: "tool" } as const],
      ["second", { id: "second", provider: "claude", name: "b", kind: "tool" } as const],
    ]);

    expect(findLatestPermissionRequest(pending)?.id).toBe("second");
  });
});
