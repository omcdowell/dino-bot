import { expect, type Page } from "@playwright/test";
import { observeDaemonMessages } from "./plain-json-socket";

interface TimelineSubscriptionWaitOptions {
  timeout?: number;
}

export async function observeTimelineSubscriptions(page: Page) {
  let acknowledgedAgentIds: string[] | null = null;

  await observeDaemonMessages(page, (message) => {
    if (message.type !== "agent.timeline.set_subscription.response") return;
    const response = message.payload as { agentIds?: unknown } | undefined;
    if (!Array.isArray(response?.agentIds)) return;
    acknowledgedAgentIds = response.agentIds.filter(
      (agentId): agentId is string => typeof agentId === "string",
    );
  });

  return {
    /**
     * Forget what the daemon acknowledged so far. Use this before a reload, so a wait that
     * follows can only be satisfied by a subscription the reloaded app actually sent.
     */
    reset(): void {
      acknowledgedAgentIds = null;
    },
    async waitForSubscribedAgents(
      agentIds: string[],
      options: TimelineSubscriptionWaitOptions = {},
    ): Promise<void> {
      const expected = [...new Set(agentIds)].sort();
      await expect
        .poll(() => acknowledgedAgentIds?.slice().sort() ?? null, {
          timeout: options.timeout ?? 15_000,
        })
        .toEqual(expected);
    },
  };
}
