import type { Page } from "@playwright/test";
import { expect, test } from "../support/fixtures";
import { buildAgentRoute, seedMockAgentWorkspace } from "../support/helpers/mock-agent";
import { HTMLISH_PARITY_MESSAGES } from "../../src/components/markdown/__fixtures__/htmlish-messages";
import { makeLongMarkdownAnswer } from "../../src/utils/__fixtures__/markdown/long-answer";

// Journeys for the app render paths (html-ish split, hydration, block split): a long chat opens
// with the same rendering as before, and a long streamed answer ends up rendered exactly as the
// same answer parsed whole. Each prints one `[render-paths]` JSON line of timings.

const TURNS = 1_000; // a user message and an assistant reply each: 2,000 messages
// The chat list is virtualized and loads older pages as the reader nears the top, so the snapshot
// scrolls up a tall page through the newest turns: enough to cover every fixture message (one per
// turn, in rotation).
const SNAPSHOT_TURNS = 60;
const TALL_VIEWPORT = { width: 1280, height: 8_000 };
const WHEEL_STEP_PX = 4_000;

function replyForTurn(turn: number): string {
  const messages = HTMLISH_PARITY_MESSAGES.filter((message) => message.trim().length > 0);
  return `Reply ${turn}.\n\n${messages[turn % messages.length]}`;
}

interface ChatRow {
  /** The virtualizer's row index; null for the newest rows, mounted outside the virtualizer. */
  index: number | null;
  /** Tags, the attributes a reader sees, and text of the row's chat messages. */
  text: string;
}

/** Every mounted chat row, in DOM order. */
async function readChatRows(page: Page): Promise<ChatRow[]> {
  return page
    .locator('[data-testid="agent-chat-scroll"]:visible')
    .first()
    .evaluate((root) => {
      const keep = ["href", "role", "src", "alt", "aria-label", "aria-level"];
      const walk = (node: Node, depth: number, lines: string[]) => {
        if (node.nodeType === Node.TEXT_NODE) {
          const text = node.textContent ?? "";
          // Message times are the clock at seeding: mask them so the snapshot holds across runs.
          const shown = /^\d{1,2}:\d{2}\s?[AP]M$/.test(text.trim()) ? "<time>" : text;
          if (text.trim()) lines.push(`${"  ".repeat(depth)}"${shown}"`);
          return;
        }
        if (!(node instanceof HTMLElement)) return;
        const attrs = keep
          .map((name) => (node.hasAttribute(name) ? ` ${name}=${node.getAttribute(name)}` : ""))
          .join("");
        const style = getComputedStyle(node);
        const look = `${style.fontWeight === "700" || style.fontWeight === "bold" ? " bold" : ""}${style.fontStyle === "italic" ? " italic" : ""}`;
        lines.push(`${"  ".repeat(depth)}<${node.tagName.toLowerCase()}${attrs}${look}>`);
        for (const child of node.childNodes) walk(child, depth + 1, lines);
      };
      return [...root.querySelectorAll<HTMLElement>("[data-history-row-id]")].map((row) => {
        const lines: string[] = [];
        for (const message of row.querySelectorAll(
          '[data-testid="assistant-message"], [data-testid="user-message"]',
        )) {
          lines.push("---");
          walk(message, 0, lines);
        }
        const index = row.getAttribute("data-index");
        return { index: index === null ? null : Number(index), text: lines.join("\n") };
      });
    });
}

/** Waits until two reads of the chat 250 ms apart are the same (rows measured, anchor settled). */
async function settledChat(page: Page): Promise<ChatRow[]> {
  let previous = "";
  let rows: ChatRow[] = [];
  await expect
    .poll(
      async () => {
        rows = await readChatRows(page);
        const now = JSON.stringify(rows);
        const same = now === previous;
        previous = now;
        return same;
      },
      { intervals: [250], timeout: 30_000 },
    )
    .toBe(true);
  return rows;
}

function userTurn(row: ChatRow): number | null {
  const match = /"Long chat turn (\d+)"/.exec(row.text);
  return match ? Number(match[1]) : null;
}

/**
 * Rows that follow each other in the chat: a run of consecutive indexes, or the unindexed tail.
 * At the bottom the last virtualized row is mounted, so the tail follows it there.
 */
function contiguousRuns(rows: ChatRow[], atBottom: boolean): ChatRow[][] {
  const runs: ChatRow[][] = [];
  for (const row of rows) {
    const run = runs.at(-1);
    const previous = run?.at(-1);
    const follows =
      previous !== undefined &&
      (row.index === null
        ? previous.index === null || atBottom
        : previous.index !== null && row.index === previous.index + 1);
    if (run && follows) run.push(row);
    else runs.push([row]);
  }
  return runs;
}

/** Each turn mounted whole: its user row and every row up to the next user row. */
function completeTurns(rows: ChatRow[], lastTurn: number, atBottom: boolean): Map<number, string> {
  const turns = new Map<number, string>();
  const runs = contiguousRuns(rows, atBottom);
  for (const run of runs) {
    let current: { turn: number; texts: string[] } | null = null;
    for (const row of run) {
      const turn = userTurn(row);
      if (turn !== null) {
        if (current) turns.set(current.turn, current.texts.join("\n"));
        current = { turn, texts: [] };
      }
      current?.texts.push(row.text);
    }
    // The newest turn has nothing after it: it is whole once its run ends the chat.
    if (current?.turn === lastTurn && atBottom && run === runs.at(-1)) {
      turns.set(current.turn, current.texts.join("\n"));
    }
  }
  return turns;
}

/** Scrolls up from the newest turn until the newest `count` turns have each been seen whole. */
async function collectNewestTurns(page: Page, lastTurn: number, count: number): Promise<string> {
  const seen = new Map<number, string>();
  const wanted = (turn: number) => turn > lastTurn - count;
  const scroll = page.locator('[data-testid="agent-chat-scroll"]:visible').first();
  await scroll.hover();
  for (let step = 0; step < 120; step += 1) {
    const rows = await settledChat(page);
    const atBottom = await scroll.evaluate(
      (element) => element.scrollTop + element.clientHeight >= element.scrollHeight - 2,
    );
    for (const [turn, text] of completeTurns(rows, lastTurn, atBottom)) {
      if (!wanted(turn)) continue;
      const earlier = seen.get(turn);
      if (earlier !== undefined) {
        expect(text, `turn ${turn} renders the same each time`).toBe(earlier);
      }
      seen.set(turn, text);
    }
    if (seen.size === count) break;
    // A wheel, as a reader scrolls: the chat re-pins programmatic scrolls to the newest reply.
    await page.mouse.wheel(0, -WHEEL_STEP_PX);
  }
  const missing = Array.from({ length: count }, (_, k) => lastTurn - k).filter(
    (turn) => !seen.has(turn),
  );
  expect(missing, "turns never seen whole").toEqual([]);
  return [...seen.entries()]
    .sort(([a], [b]) => a - b)
    .map(([, text]) => text)
    .join("\n");
}

async function openChat(page: Page, agent: { workspaceId: string; agentId: string }) {
  const started = Date.now();
  await page.goto(buildAgentRoute(agent.workspaceId, agent.agentId), { waitUntil: "commit" });
  return started;
}

test("opens a 2,000-message chat with the recorded rendering", async ({ page }, testInfo) => {
  testInfo.setTimeout(900_000);
  const agent = await seedMockAgentWorkspace({
    repoPrefix: "render-paths-long-chat-",
    title: "Render paths: long chat",
    featureValues: {
      mockAssistantResponses: Array.from({ length: TURNS }, (_, turn) => replyForTurn(turn)),
    },
  });
  try {
    for (let turn = 0; turn < TURNS; turn += 1) {
      await agent.client.sendAgentMessage(agent.agentId, `Long chat turn ${turn}`);
      await agent.client.waitForFinish(agent.agentId, 15_000);
    }
    const lastReply = page.getByText(`Reply ${TURNS - 1}.`, { exact: true });
    await page.setViewportSize(TALL_VIEWPORT);
    const started = await openChat(page, agent);
    await expect(page.getByTestId("assistant-message").first()).toBeVisible({ timeout: 60_000 });
    const firstMessageMs = Date.now() - started;
    await expect(lastReply).toBeVisible({ timeout: 60_000 });
    const lastReplyMs = Date.now() - started;
    const serialized = await collectNewestTurns(page, TURNS - 1, SNAPSHOT_TURNS);
    expect(serialized).toMatchSnapshot("long-chat.txt");
    console.log(
      `[render-paths] ${JSON.stringify({ journey: "long-chat", firstMessageMs, lastReplyMs })}`,
    );
  } finally {
    await agent.cleanup();
  }
});

/** Scrolls a chat from its newest row to its oldest and returns every row's text, in order. */
async function readWholeChat(page: Page): Promise<string[]> {
  const indexed = new Map<number, string>();
  let tail: string[] = [];
  const scroll = page.locator('[data-testid="agent-chat-scroll"]:visible').first();
  await scroll.hover();
  for (let step = 0; step < 120; step += 1) {
    const rows = await settledChat(page);
    for (const row of rows) {
      if (row.index === null) continue;
      const earlier = indexed.get(row.index);
      if (earlier !== undefined) {
        expect(row.text, `row ${row.index} renders the same each time`).toBe(earlier);
      }
      indexed.set(row.index, row.text);
    }
    // The newest rows sit outside the virtualizer and stay mounted while the reader scrolls.
    tail = rows.filter((row) => row.index === null).map((row) => row.text);
    const atTop = await scroll.evaluate((element) => element.scrollTop === 0);
    if (atTop && indexed.has(0)) break;
    await page.mouse.wheel(0, -WHEEL_STEP_PX);
  }
  const count = indexed.size === 0 ? 0 : Math.max(...indexed.keys()) + 1;
  expect(indexed.size, "every virtualized row was seen").toBe(count);
  return [...Array.from({ length: count }, (_, index) => indexed.get(index) ?? ""), ...tail];
}

const LONG_ANSWER_PROMPT = "Write the long answer.";

test("streams a 500-paragraph answer that renders as the same answer parsed whole", async ({
  page,
}, testInfo) => {
  testInfo.setTimeout(900_000);
  const answer = makeLongMarkdownAnswer(500);
  const streamedAgent = await seedMockAgentWorkspace({
    repoPrefix: "render-paths-stream-",
    title: "Render paths: streamed answer",
    featureValues: {
      mockStreamingAssistantResponse: answer,
      mockStreamingAssistantIntervalMs: 1,
    },
  });
  // The same answer arrives in one settled event: the app parses it whole, once.
  const settledAgent = await seedMockAgentWorkspace({
    repoPrefix: "render-paths-settled-",
    title: "Render paths: settled answer",
    featureValues: { mockAssistantResponses: [answer] },
  });
  try {
    await page.setViewportSize(TALL_VIEWPORT);
    await openChat(page, streamedAgent);
    await expect(page.getByTestId("agent-chat-scroll").first()).toBeAttached({ timeout: 60_000 });
    const sent = Date.now();
    await streamedAgent.client.sendAgentMessage(streamedAgent.agentId, LONG_ANSWER_PROMPT);
    const tail = page.getByText("Paragraph 499:", { exact: false });
    await expect(tail).toBeVisible({ timeout: 600_000 });
    await streamedAgent.client.waitForFinish(streamedAgent.agentId, 600_000);
    const streamedMs = Date.now() - sent;
    const streamed = await readWholeChat(page);

    await settledAgent.client.sendAgentMessage(settledAgent.agentId, LONG_ANSWER_PROMPT);
    await settledAgent.client.waitForFinish(settledAgent.agentId, 60_000);
    await openChat(page, settledAgent);
    await expect(tail).toBeVisible({ timeout: 120_000 });
    const whole = await readWholeChat(page);

    expect(streamed.join("\n")).toContain("Paragraph 499:");
    expect(streamed.length).toBeGreaterThan(100);
    expect(streamed).toEqual(whole);
    console.log(
      `[render-paths] ${JSON.stringify({ journey: "stream-500", chars: answer.length, rows: streamed.length, streamedMs })}`,
    );
  } finally {
    await streamedAgent.cleanup();
    await settledAgent.cleanup();
  }
});
