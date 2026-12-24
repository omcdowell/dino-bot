import { appendFileSync, mkdirSync } from "node:fs";
import path from "node:path";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import type { Locator, Page } from "@playwright/test";
import { expect, test } from "../support/fixtures";
import {
  createBotHistoryLab,
  readHistory,
  restartDaemon,
  RUNS,
  type BotHistoryLab,
} from "../support/helpers/bot-history";
import { a, all, ask, DEEP, longLog, q } from "../support/helpers/bot-history-long";
import {
  cutConnectionDuringOlderPage,
  delayAgentBootstrapTimelineResponse,
  delayAgentOlderTimelineResponse,
  holdAgentOlderTimelinePages,
} from "../support/helpers/agent-timeline-gate";
import { connectDaemonClient } from "../support/helpers/daemon-client-loader";
import { openAgentRoute } from "../support/helpers/mock-agent";
import {
  expectTimelinePromptPositionPreserved,
  rememberTimelinePromptPosition,
} from "../support/helpers/timeline-pagination";

/** Where the screenshots and timings go. */
const OUT = process.env.BOT_HISTORY_OUT ?? path.join(process.cwd(), "test-results/bot-history");
mkdirSync(OUT, { recursive: true });
/** Resolves once what the last scroll changed is painted. */
const painted = () =>
  new Promise<void>((resolve) => {
    requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
  });
const BIG = 6250;
const note = (row: object) =>
  appendFileSync(path.join(OUT, "rows.jsonl"), `${JSON.stringify(row)}\n`);

/** The engine each bot's chat runs on. The `late` ones start with an empty log. */
const BOTS = {
  codex: "codex",
  claude: "claude",
  agy: "agy",
  late: "agy",
  sent: "agy",
  pi: "pi",
  "pi-late": "pi",
  "pi-sent": "pi",
} as const;
type Bot = keyof typeof BOTS;
interface Chat {
  agentId: string;
  workspaceId: string;
}

const t = test.extend<{ daemon: DaemonClient }, { lab: BotHistoryLab; chats: Record<Bot, Chat> }>({
  lab: [
    async ({ browserName: _b }, provide) => {
      const lab = await createBotHistoryLab(Object.keys(BOTS));
      longLog(lab.dir, "claude", BIG, () => 1, 1400);
      for (const b of ["late", "pi-late"]) longLog(lab.dir, b, 0, () => 0);
      for (const b of ["codex", "agy", "sent", "pi", "pi-sent"])
        longLog(lab.dir, b, 400, (n) => (n === 330 ? 70 : 1));
      try {
        await provide(lab);
      } finally {
        await lab.close();
      }
    },
    { scope: "worker" },
  ],
  e2eDaemonEnvironment: [async ({ lab }, provide) => provide(lab.environment), { scope: "worker" }],
  e2eDaemonConfig: [async ({ lab }, provide) => provide(lab.daemonConfig), { scope: "worker" }],
  // Opened once per daemon, before any test: a bot's chat and its project outlive the test that shows them.
  chats: [
    async ({ e2eWorker }, provide) => {
      void e2eWorker;
      const client = await connectDaemonClient<DaemonClient>({ clientIdPrefix: "older-chats" });
      const codex = await openChat(client, "codex");
      const agy = await openChat(client, "agy");
      const claude = await openChat(client, "claude");
      const late = await openChat(client, "late");
      const sent = await openChat(client, "sent");
      const pi = await openChat(client, "pi");
      const piLate = await openChat(client, "pi-late");
      const piSent = await openChat(client, "pi-sent");
      await client.close();
      await provide({
        codex,
        agy,
        claude,
        late,
        sent,
        pi,
        "pi-late": piLate,
        "pi-sent": piSent,
      });
    },
    { scope: "worker", timeout: 300_000, auto: true },
  ],
  daemon: async ({ chats: _chats }, provide) => {
    const client = await connectDaemonClient<DaemonClient>({ clientIdPrefix: "older" });
    await provide(client);
    await client.close();
  },
});

// Every worker has a daemon and bots of its own, and no test needs what another left behind. One after
// the other they were most of the last three minutes of the whole suite.
t.describe.configure({ mode: "parallel" });

/** A bot's chat with its newest rows loaded. */
async function openChat(daemon: DaemonClient, bot: Bot): Promise<Chat> {
  await daemon.invokePluginRpc("bots", "bots.set-chat", {
    botId: bot,
    chat: { provider: RUNS[BOTS[bot]][0] },
  });
  const { agentId } = (await daemon.invokePluginRpc("bots", "bots.open", { botId: bot })) as {
    agentId: string;
  };
  // A new Codex chat may start without its history; a reload replays it.
  if (bot === "codex") await daemon.refreshAgent(agentId);
  await expect
    .poll(
      async () =>
        (await daemon.fetchAgentTimeline(agentId, { direction: "tail", limit: 1 })).entries.length,
      { timeout: 60_000 },
    )
    .toBe(bot.endsWith("late") ? 0 : 1);
  const agent = (await daemon.fetchAgent({ agentId }))?.agent;
  return { agentId, workspaceId: agent!.workspaceId! };
}

const chatScroll = (page: Page) =>
  page.locator('[data-testid="agent-chat-scroll"]:visible').first();
const scrollTop = (scroll: Locator) => scroll.evaluate((element) => element.scrollTop);

/** Scrolls up until the chat has nothing further above. */
async function scrollToTop(page: Page): Promise<Locator> {
  const scroll = chatScroll(page);
  await scroll.hover();
  do {
    await page.mouse.wheel(0, -1500);
    await page.evaluate(painted);
  } while ((await scrollTop(scroll)) > 0);
  return scroll;
}

const complete = (expected: string[]) => ({
  shown: expected.length,
  oldest: expected[0],
  newest: expected.at(-1),
  gaps: [],
  duplicates: [],
  ordered: true,
});

// The plain way up is in bot-chat-history.spec.ts, for every engine.
for (const bot of ["codex", "agy", "pi"] as const)
  t(
    `${bot}: scrolls up to the first message, through a turn of 70 calls and an import`,
    async ({ page, chats }) => {
      t.setTimeout(300_000);
      await openAgentRoute(page, chats[bot]);
      const shown = await readHistory(page, all(400));
      await page.screenshot({ path: path.join(OUT, `${bot}-top.png`) });
      note({ bot, ...shown });
      expect(shown).toMatchObject(complete(all(400)));
    },
  );

t(
  "slow connection: the page stays where it was when older rows arrive",
  async ({ page, chats }) => {
    t.setTimeout(120_000);
    const ids = chats.codex;
    const gate = await delayAgentOlderTimelineResponse(page, ids.agentId);
    await openAgentRoute(page, ids);
    await expect(page.getByText(a(400)).first()).toBeVisible({ timeout: 30_000 });
    const scroll = await scrollToTop(page);
    await gate.waitForDelayedResponse();
    await expect(page.getByTestId("load-older-history-spinner")).toBeVisible();
    const text = (await scroll.innerText()).match(/HM-q-(\d+)/)![1]!;
    const before = await rememberTimelinePromptPosition(page, ask(Number(text)));
    await page.screenshot({ path: path.join(OUT, "slow-waiting.png") });
    gate.release();
    await expect.poll(() => scrollTop(scroll), { timeout: 15_000 }).toBeGreaterThan(200);
    await expectTimelinePromptPositionPreserved(page, before);
    await page.screenshot({ path: path.join(OUT, "slow-arrived.png") });
  },
);

t(
  "connection cut while older rows load: they come on the next one, without a scroll",
  async ({ page, chats }) => {
    t.setTimeout(120_000);
    const ids = chats.codex;
    const connection = await cutConnectionDuringOlderPage(page, ids.agentId);
    await openAgentRoute(page, ids);
    await expect(page.getByText(a(400)).first()).toBeVisible({ timeout: 30_000 });
    const scroll = await scrollToTop(page);
    await connection.waitForOlderPage();
    const oldest = Number((await scroll.innerText()).match(/HM-q-(\d+)/)![1]!);
    await connection.cut();
    try {
      // The reader does nothing. Rows put above the ones on screen leave the scroll below the top.
      await expect.poll(() => scrollTop(scroll), { timeout: 30_000 }).toBeGreaterThan(200);
    } finally {
      await page.screenshot({ path: path.join(OUT, "cut-while-loading.png") });
    }
    await expect(page.getByText(ask(oldest)).first()).toBeInViewport();
  },
);

t("pi: a search finds a message from long before the loaded ones", async ({ page, chats }) => {
  t.setTimeout(120_000);
  await openAgentRoute(page, chats.pi);
  await page.getByText(a(400)).first().click({ timeout: 30_000 });
  await page.keyboard.press("ControlOrMeta+f");
  await page.getByRole("textbox", { name: "Find in pane", exact: true }).fill(DEEP);
  await expect(page.getByRole("status", { name: "Find matches" })).toHaveText(/1/, {
    timeout: 30_000,
  });
  await expect(page.getByText(a(9)).first()).toBeInViewport({ timeout: 30_000 });
  await page.screenshot({ path: path.join(OUT, "pi-found.png") });
});

t("25,000 entries: opens at the newest and finds an old message", async ({ page, chats }) => {
  t.setTimeout(300_000);
  const start = Date.now();
  await openAgentRoute(page, chats.claude);
  await expect(page.getByText(a(BIG)).first()).toBeVisible({ timeout: 60_000 });
  note({ bot: "claude", openMs: Date.now() - start });
  await page.screenshot({ path: path.join(OUT, "big-open.png") });
  await page.getByText(a(BIG)).first().click();
  await page.keyboard.press("ControlOrMeta+f");
  const find = page.getByRole("textbox", { name: "Find in pane", exact: true });
  const asked = Date.now();
  await find.fill(DEEP);
  await expect(page.getByRole("status", { name: "Find matches" })).toHaveText(/1/, {
    timeout: 60_000,
  });
  await expect(page.getByText(a(9)).first()).toBeInViewport({ timeout: 60_000 });
  note({ bot: "claude", findMs: Date.now() - asked });
  await page.screenshot({ path: path.join(OUT, "big-found.png") });
});

for (const how of ["reload", "restart"] as const)
  t(
    `a chat replaced by a ${how} while the reader is at its top goes on loading older messages`,
    async ({ page, daemon, chats }) => {
      t.setTimeout(180_000);
      const ids = chats.agy;
      const spinner = page.getByTestId("load-older-history-spinner");
      const readBackTo = (n: number) =>
        expect(async () => {
          await chatScroll(page).hover();
          await page.mouse.wheel(0, -400);
          await expect(page.getByText(ask(n)).first()).toBeInViewport({ timeout: 100 });
        }).toPass({ timeout: 30_000, intervals: [50] });
      await openAgentRoute(page, ids);
      await expect(page.getByText(a(400)).first()).toBeVisible({ timeout: 30_000 });
      // Past 100 loaded rows the app keeps more of them than the 40 a new timeline starts with, so
      // the oldest one it shows is not in the new timeline.
      await readBackTo(360);
      // The app is closed while the timeline starts over, so what it kept is from the old one.
      await page.goto("about:blank");
      if (how === "reload") await daemon.refreshAgent(ids.agentId);
      else await restartDaemon(daemon);
      expect((await openChat(daemon, "agy")).agentId).toBe(ids.agentId);
      // The new timeline is held until the reader is at the top of every row the app kept.
      const gate = await delayAgentBootstrapTimelineResponse(page, ids.agentId);
      await openAgentRoute(page, ids);
      await expect(page.getByText(a(400)).first()).toBeVisible({ timeout: 30_000 });
      await gate.waitForDelayedResponse();
      let oldest = Number.NaN;
      await expect(async () => {
        const before = oldest;
        const scroll = await scrollToTop(page);
        oldest = Number((await scroll.innerText()).match(/HM-q-(\d+)/)![1]);
        await expect(spinner).toBeHidden({ timeout: 100 });
        expect(oldest).toBe(before);
      }).toPass({ timeout: 30_000 });
      expect(oldest).toBeLessThan(388);
      gate.release();
      gate.releaseCatchUp();
      try {
        await readBackTo(340);
      } finally {
        await page.screenshot({ path: path.join(OUT, `replaced-${how}.png`) });
      }
    },
  );

t(
  "a jump that lands at the top of the loaded rows brings the older ones, and the message stays in place",
  async ({ page, chats }) => {
    const ids = chats.codex;
    const pages = await holdAgentOlderTimelinePages(page, ids.agentId);
    await openAgentRoute(page, ids);
    await page.getByText(a(400)).first().click({ timeout: 30_000 });
    await page.keyboard.press("ControlOrMeta+f");
    await page.getByRole("textbox", { name: "Find in pane", exact: true }).fill(q(200));
    await pages.waitForRequestCount(1);
    pages.releasePage(1);
    pages.releasePage(2);
    const message = page.getByText(ask(200)).first();
    await expect(message).toBeInViewport({ timeout: 30_000 });
    // The reader does nothing from here on. The rows above come from the app's own store first.
    await expect(page.getByText(a(199)).first()).toBeAttached({ timeout: 20_000 });
    const above = await scrollTop(chatScroll(page));
    expect(above).toBeGreaterThan(200);
    for (let k = 0; k < 40; k++) await page.evaluate(painted);
    await expect(message).toBeInViewport();
    const chat = (await chatScroll(page).boundingBox())!.y;
    const offset = (await message.boundingBox())!.y - chat;
    expect(offset).toBeGreaterThanOrEqual(0);
    expect(offset).toBeLessThan(100); // where the jump put it: just below the top
  },
);

t(
  "after a jump to an old message, scrolling up brings the ones just above it first",
  async ({ page, chats }) => {
    t.setTimeout(120_000);
    const ids = chats.codex;
    const pages = await holdAgentOlderTimelinePages(page, ids.agentId);
    await openAgentRoute(page, ids);
    await page.getByText(a(400)).first().click({ timeout: 30_000 });
    await page.keyboard.press("ControlOrMeta+f");
    await page.getByRole("textbox", { name: "Find in pane", exact: true }).fill(q(200));
    await pages.waitForRequestCount(1);
    pages.releasePage(1);
    await expect(page.getByText(ask(200)).first()).toBeInViewport({ timeout: 30_000 });
    const scroll = await scrollToTop(page);
    const top = Number((await scroll.innerText()).match(/HM-q-(\d+)/)![1]!);
    await pages.waitForRequestCount(2);
    pages.releasePage(2);
    try {
      await expect(async () => {
        await scroll.hover();
        await page.mouse.wheel(0, -100);
        await expect(page.getByText(ask(top - 1)).first()).toBeInViewport({ timeout: 100 });
      }).toPass({ timeout: 15_000 });
    } finally {
      await page.screenshot({ path: path.join(OUT, "above-hit.png") });
    }
  },
);

for (const bot of ["agy", "pi"] as const)
  t(
    `${bot}: a chat reloaded while it is open still goes back to the first message`,
    async ({ page, daemon, chats }) => {
      t.setTimeout(300_000);
      await openAgentRoute(page, chats[bot]);
      await expect(page.getByText(a(400)).first()).toBeVisible({ timeout: 30_000 });
      await daemon.refreshAgent(chats[bot].agentId);
      const shown = await readHistory(page, all(400));
      note({ bot: `${bot} reloaded`, ...shown });
      await page.screenshot({ path: path.join(OUT, `${bot}-reloaded-top.png`) });
      expect(shown).toMatchObject(complete(all(400)));
    },
  );

for (const bot of ["late", "pi-late"] as const)
  t(
    `${BOTS[bot]}: an open, empty chat whose history arrives with a reload goes back to the first message`,
    async ({ page, daemon, lab, chats }) => {
      t.setTimeout(300_000);
      const { agentId } = chats[bot];
      await openAgentRoute(page, chats[bot]);
      await expect(page.getByText("Start chatting with this agent...")).toBeVisible({
        timeout: 30_000,
      });
      longLog(lab.dir, bot, 400, () => 1);
      await daemon.refreshAgent(agentId);
      const shown = await readHistory(page, all(400));
      note({ bot: `${BOTS[bot]}: empty, reloaded`, ...shown });
      await page.screenshot({ path: path.join(OUT, `${BOTS[bot]}-empty-reloaded-top.png`) });
      expect(shown).toMatchObject(complete(all(400)));
    },
  );

for (const bot of ["sent", "pi-sent"] as const)
  t(
    `${BOTS[bot]}: a message sent right after a reload is shown, and the chat goes back to the first message`,
    async ({ page, daemon, chats }) => {
      t.setTimeout(300_000);
      const { agentId } = chats[bot];
      await openAgentRoute(page, chats[bot]);
      await expect(page.getByText(a(400)).first()).toBeVisible({ timeout: 30_000 });
      await daemon.refreshAgent(agentId);
      await daemon.sendMessage(agentId, ask(401));
      // Pi runs for real against a local model server; the faked CLIs answer no messages.
      const expected = [...all(400), q(401), ...(BOTS[bot] === "pi" ? [a(401)] : [])];
      const shown = await readHistory(page, expected);
      note({ bot: `${BOTS[bot]}: sent after a reload`, ...shown });
      await page.screenshot({ path: path.join(OUT, `${BOTS[bot]}-sent-top.png`) });
      expect(shown).toMatchObject(complete(expected));
    },
  );
