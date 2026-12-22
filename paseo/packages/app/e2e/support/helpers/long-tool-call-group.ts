import type { Page } from "@playwright/test";
import { daemonWsRoutePattern } from "./daemon-port";
import { connectPlainJson } from "./plain-json-socket";

interface TimelineEnvelope {
  message?: {
    type?: string;
    payload?: {
      agentId?: string;
      seq?: number;
      event?: { type?: string; item?: { type?: string; callId?: string; status?: string } };
    };
  };
}

function parseEnvelope(message: string | Buffer): TimelineEnvelope | null {
  try {
    return JSON.parse(message.toString()) as TimelineEnvelope;
  } catch {
    return null;
  }
}

/**
 * Repeats the agent's first finished tool call `extraCalls` times as it streams to the page, so
 * its first group is long enough to scroll. The mock agent's own groups hold two calls. Later
 * events move up by as many sequence numbers, so the page sees one unbroken timeline.
 */
export async function lengthenFirstToolCallGroup(
  page: Page,
  agentId: string,
  extraCalls: number,
): Promise<void> {
  let sequenceOffset = 0;
  await page.routeWebSocket(daemonWsRoutePattern(), (ws) => {
    const server = connectPlainJson(ws);
    ws.onMessage((message) => server.send(message));
    server.onMessage((message) => {
      const envelope = parseEnvelope(message);
      const payload = envelope?.message?.payload;
      if (
        envelope?.message?.type !== "agent_stream" ||
        payload?.agentId !== agentId ||
        typeof payload.seq !== "number"
      ) {
        ws.send(message);
        return;
      }
      payload.seq += sequenceOffset;
      ws.send(JSON.stringify(envelope));

      const item = payload.event?.type === "timeline" ? payload.event.item : undefined;
      if (sequenceOffset > 0 || item?.type !== "tool_call" || item.status !== "completed") return;
      const { callId } = item;
      for (let index = 0; index < extraCalls; index += 1) {
        item.callId = `${callId}:${index}`;
        payload.seq += 1;
        ws.send(JSON.stringify(envelope));
      }
      sequenceOffset = extraCalls;
    });
  });
}
