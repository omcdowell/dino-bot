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

export interface ToolCallFeed {
  /** Resolves once the agent's first finished call has reached the page. */
  started: Promise<void>;
  /** Sends the page this many more finished calls of the same, still running, turn. */
  add: (calls: number) => void;
  /** Lets the rest of the turn through. */
  finish: () => void;
}

function parseEnvelope(message: string | Buffer): TimelineEnvelope | null {
  try {
    return JSON.parse(message.toString()) as TimelineEnvelope;
  } catch {
    return null;
  }
}

/**
 * Stops an agent's stream after its first finished tool call, so its turn stays running, and lets
 * the test decide when further calls of that group arrive. Each is a copy of the first under its
 * own id; sequence numbers are shifted so the page sees one unbroken timeline.
 */
export async function feedToolCalls(page: Page, agentId: string): Promise<ToolCallFeed> {
  let firstCall: TimelineEnvelope | null = null;
  let added = 0;
  let finished = false;
  let sendToPage: (envelope: TimelineEnvelope) => void = () => {
    throw new Error("Expected the page to be connected");
  };
  const held: TimelineEnvelope[] = [];
  let markStarted = () => {};
  const started = new Promise<void>((resolve) => {
    markStarted = resolve;
  });

  const sendShifted = (envelope: TimelineEnvelope) => {
    const shifted = structuredClone(envelope);
    const payload = shifted.message?.payload;
    if (typeof payload?.seq === "number") payload.seq += added;
    sendToPage(shifted);
  };

  await page.routeWebSocket(daemonWsRoutePattern(), (ws) => {
    const server = connectPlainJson(ws);
    ws.onMessage((message) => server.send(message));
    server.onMessage((message) => {
      const envelope = parseEnvelope(message);
      const payload = envelope?.message?.payload;
      // The turn's end is held with the rest, though it has no sequence number of its own.
      if (!envelope || envelope.message?.type !== "agent_stream" || payload?.agentId !== agentId) {
        ws.send(message);
        return;
      }
      sendToPage = (next) => ws.send(JSON.stringify(next));
      if (firstCall && !finished) {
        held.push(envelope);
        return;
      }
      sendShifted(envelope);
      const item = payload.event?.type === "timeline" ? payload.event.item : undefined;
      if (!firstCall && item?.type === "tool_call" && item.status === "completed") {
        firstCall = envelope;
        markStarted();
      }
    });
  });

  return {
    started,
    add: (calls) => {
      if (!firstCall || finished) throw new Error("Expected a running, started turn");
      for (let index = 0; index < calls; index += 1) {
        added += 1;
        const copy = structuredClone(firstCall);
        const item = copy.message?.payload?.event?.item;
        if (item) item.callId = `${item.callId}:${added}`;
        sendShifted(copy);
      }
    },
    finish: () => {
      finished = true;
      for (const envelope of held.splice(0)) sendShifted(envelope);
    },
  };
}
