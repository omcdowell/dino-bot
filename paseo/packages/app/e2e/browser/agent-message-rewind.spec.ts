import type { Locator } from "@playwright/test";
import { expect, test, type Page } from "../support/fixtures";
import { expectAgentIdle, expectAgentReadyToInterrupt } from "../support/helpers/agent-stream";
import {
  cancelAgent,
  fillComposerDraft,
  expectComposerDraft,
  expectComposerVisible,
  submitMessage,
} from "../support/helpers/composer";
import { expectNearBottom, scrollChatAwayFromBottom } from "../support/helpers/agent-bottom-anchor";
import { holdRewindCompletion } from "../support/helpers/agent-timeline-gate";
import { openAgentRoute, seedMockAgentWorkspace } from "../support/helpers/mock-agent";

async function completeSubmittedTurn(
  page: Page,
  agent: Awaited<ReturnType<typeof seedMockAgentWorkspace>>,
  prompt: string,
): Promise<Locator> {
  const before = await agent.client.fetchAgent({ agentId: agent.agentId });
  const lastUserMessageAtBefore = before?.agent.lastUserMessageAt ?? null;
  await submitMessage(page, prompt);
  const userMessage = page.getByTestId("user-message").filter({ hasText: prompt });
  await expect(userMessage).toBeVisible();
  // The optimistic row shows before the page's request reaches the daemon. waitForFinish on the
  // test's own connection must wait for the daemon's echo of this prompt, or it can answer with
  // the idle state from before this turn and the stream is then still running.
  await expect(userMessage).toHaveAttribute("aria-busy", "false");

  // The bubble above is the composer's optimistic echo: it shows before the daemon has a turn
  // for this prompt. Asked then, wait_for_finish has nothing to wait for and answers "idle" at
  // once, and the checks below match the PREVIOUS turn's end marker while this turn streams for
  // ten seconds. Wait until the daemon has recorded this prompt (lastUserMessageAt moves only
  // when the provider echoes the user message, i.e. inside this turn), then for this turn's end.
  await agent.client.waitForAgentUpsert(
    agent.agentId,
    (snapshot) => snapshot.lastUserMessageAt !== lastUserMessageAtBefore,
    30_000,
  );
  const finish = await agent.client.waitForFinish(agent.agentId, 30_000);
  expect(finish.status).toBe("idle");
  // The page has applied the end of this turn too (no Stop button), so nothing streams into the
  // timeline after this returns.
  await expectAgentIdle(page);
  await expect(page.getByText("(end of synthetic stream)", { exact: true }).last()).toBeVisible();
  return userMessage;
}

async function rewindConversation(page: Page, userMessage: Locator, prompt: string): Promise<void> {
  await userMessage.getByText(prompt, { exact: true }).hover();
  await userMessage.getByRole("button", { name: "Rewind to this message", exact: true }).click();
  await page.getByRole("menuitem", { name: "Rewind conversation", exact: true }).click();
}

async function expectTurnCompletesNormally(
  page: Page,
  agent: Awaited<ReturnType<typeof seedMockAgentWorkspace>>,
): Promise<void> {
  const finish = await agent.client.waitForFinish(agent.agentId, 30_000);
  expect(finish.status).toBe("idle");
  await expect(page.getByText("(end of synthetic stream)", { exact: true }).last()).toBeVisible();
  await expectAgentIdle(page);
}

test.describe("Agent message rewind", () => {
  test("rewinds a submitted prompt without replaying history and preserves a human draft", async ({
    page,
  }) => {
    test.setTimeout(90_000);
    const retainedPrompt = "Keep this completed turn after rewind.";
    const rewoundPrompt = "Remove this completed turn after rewind.";
    const preservedDraft = "Keep this human draft after rewind.";
    const agent = await seedMockAgentWorkspace({
      repoPrefix: "message-rewind-roundtrip-",
      title: "Message rewind roundtrip",
      model: "ten-second-stream",
    });

    try {
      const rewindCompletion = await holdRewindCompletion(page, agent.agentId);
      await openAgentRoute(page, agent);
      await expectComposerVisible(page);
      await completeSubmittedTurn(page, agent, retainedPrompt);
      const userMessage = await completeSubmittedTurn(page, agent, rewoundPrompt);
      await scrollChatAwayFromBottom(page, {
        deltaY: -900,
        minDistanceFromBottom: 300,
      });
      await fillComposerDraft(page, preservedDraft);
      rewindCompletion.clearTimelineStreamCount();

      const rewind = rewindConversation(page, userMessage, rewoundPrompt);
      await rewindCompletion.waitForDelayedResponse();
      await expect(page.getByTestId("rewind-menu-conversation")).toBeDisabled();
      expect(rewindCompletion.timelineStreamCount()).toBe(0);
      rewindCompletion.release();
      await rewind;

      await expect(page.getByTestId("user-message").filter({ hasText: rewoundPrompt })).toHaveCount(
        0,
      );
      await expectComposerDraft(page, preservedDraft);
      await expectNearBottom(page);
    } finally {
      await agent.cleanup();
    }
  });

  test("keeps a pre-acknowledgement turn running after rewind is rejected", async ({ page }) => {
    test.setTimeout(90_000);
    // The mock holds this prompt's echo (the provider's acknowledgement) until the test releases
    // it, so the rewind below always lands before the acknowledgement, however slow the page is.
    // (It was a 2 s "delay synthetic user message" window; under load the click came after it.)
    const prompt = "Hold synthetic user message until released.";
    const rewindError = "Cannot rewind before the provider acknowledges the submitted prompt";
    const agent = await seedMockAgentWorkspace({
      repoPrefix: "message-rewind-pre-echo-",
      title: "Message rewind pre-echo",
      model: "ten-second-stream",
    });

    try {
      await openAgentRoute(page, agent);
      await expectComposerVisible(page);
      await submitMessage(page, prompt);
      const userMessage = page.getByTestId("user-message").filter({ hasText: prompt });
      await expect(userMessage).toBeVisible();
      await expectAgentReadyToInterrupt(page);

      await rewindConversation(page, userMessage, prompt);

      await expect(page.getByText(rewindError, { exact: true })).toBeVisible();
      await expectAgentReadyToInterrupt(page);
      // The provider acknowledges the prompt now (mock-load-test-agent.ts,
      // MOCK_LOAD_TEST_RELEASE_USER_MESSAGE_FEATURE) and the turn streams to its end.
      await agent.client.setAgentFeature(agent.agentId, "mockReleaseUserMessage", true);
      await expectTurnCompletesNormally(page, agent);
    } finally {
      await agent.cleanup();
    }
  });

  test("does not offer rewind for daemon-handled prompts", async ({ page }) => {
    const commandPrompt = "/mock handled-command";
    // The mock streams this turn until it is interrupted (mock-load-test-agent.ts), so the Stop
    // below always finds it running, however long the page takes to show the rewind button.
    // (It was the ten-second stream; under load the turn ended before Stop was looked for.)
    const providerPrompt =
      "Keep this provider-bound prompt rewindable. Stream synthetic reply until interrupted.";
    const agent = await seedMockAgentWorkspace({
      repoPrefix: "message-rewind-daemon-command-",
      title: "Message rewind daemon command",
      model: "ten-second-stream",
    });

    try {
      await openAgentRoute(page, agent);
      await expectComposerVisible(page);
      await expectAgentIdle(page);

      await submitMessage(page, commandPrompt);
      const commandMessage = page.getByTestId("user-message").filter({ hasText: commandPrompt });
      await expect(commandMessage).toBeVisible();
      await expect(page.getByText("Mock command handled", { exact: true })).toBeVisible();
      await commandMessage.getByText(commandPrompt, { exact: true }).hover();
      await expect(
        commandMessage.getByRole("button", { name: "Rewind to this message", exact: true }),
      ).toHaveCount(0);

      await submitMessage(page, providerPrompt);
      const providerMessage = page.getByTestId("user-message").filter({ hasText: providerPrompt });
      await expect(providerMessage).toBeVisible();
      await expectAgentReadyToInterrupt(page);
      await providerMessage.getByText(providerPrompt, { exact: true }).hover();
      await expect(
        providerMessage.getByRole("button", { name: "Rewind to this message", exact: true }),
      ).toBeVisible();
      await cancelAgent(page);
      await expectAgentIdle(page);
    } finally {
      await agent.cleanup();
    }
  });
});
