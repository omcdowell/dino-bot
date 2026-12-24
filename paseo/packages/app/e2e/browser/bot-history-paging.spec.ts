import { appendFileSync, mkdirSync } from "node:fs";
import path from "node:path";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { expect, test } from "../support/fixtures";
import { createBotHistoryLab, RUNS, type BotHistoryLab } from "../support/helpers/bot-history";
import { a, all, ask, DEEP, longLog, q, readUp } from "../support/helpers/bot-history-long";
import { delayAgentOlderTimelineResponse } from "../support/helpers/agent-timeline-gate";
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

for (const bot of ["codex", "agy", "pi"] as const)
  t(
    `${bot}: scrolls up to the first message, through a turn of 70 calls and an import`,
    async ({ page, chats }) => {
      t.setTimeout(300_000);
      await openAgentRoute(page, chats[bot]);
      const shown = await readUp(page, all(400));
      await page.screenshot({ path: path.join(OUT, `${bot}-top.png`) });
      note({ bot, ...shown });
      expect(shown).toEqual({ shown: 800, missing: [], duplicates: [], ordered: true });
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
    const scroll = page.locator('[data-testid="agent-chat-scroll"]:visible').first();
    await scroll.hover();
    const atTop = () => scroll.evaluate((e) => e.scrollTop);
    while ((await atTop()) > 0) {
      await page.mouse.wheel(0, -1500);
      await page.evaluate(painted);
    }
    await gate.waitForDelayedResponse();
    await expect(page.getByTestId("load-older-history-spinner")).toBeVisible();
    const text = (await scroll.innerText()).match(/HM-q-(\d+)/)![1]!;
    const before = await rememberTimelinePromptPosition(page, ask(Number(text)));
    await page.screenshot({ path: path.join(OUT, "slow-waiting.png") });
    gate.release();
    await expect.poll(atTop, { timeout: 15_000 }).toBeGreaterThan(200);
    await expectTimelinePromptPositionPreserved(page, before);
    await page.screenshot({ path: path.join(OUT, "slow-arrived.png") });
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

for (const bot of ["agy", "pi"] as const)
  t(
    `${bot}: a chat reloaded while it is open still goes back to the first message`,
    async ({ page, daemon, chats }) => {
      t.setTimeout(300_000);
      await openAgentRoute(page, chats[bot]);
      await expect(page.getByText(a(400)).first()).toBeVisible({ timeout: 30_000 });
      await daemon.refreshAgent(chats[bot].agentId);
      const shown = await readUp(page, all(400));
      note({ bot: `${bot} reloaded`, ...shown });
      await page.screenshot({ path: path.join(OUT, `${bot}-reloaded-top.png`) });
      expect(shown).toEqual({ shown: 800, missing: [], duplicates: [], ordered: true });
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
      const shown = await readUp(page, all(400));
      note({ bot: `${BOTS[bot]}: empty, reloaded`, ...shown });
      await page.screenshot({ path: path.join(OUT, `${BOTS[bot]}-empty-reloaded-top.png`) });
      expect(shown).toEqual({ shown: 800, missing: [], duplicates: [], ordered: true });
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
      const shown = await readUp(page, expected);
      note({ bot: `${BOTS[bot]}: sent after a reload`, ...shown });
      await page.screenshot({ path: path.join(OUT, `${BOTS[bot]}-sent-top.png`) });
      expect(shown).toEqual({
        shown: expected.length,
        missing: [],
        duplicates: [],
        ordered: true,
      });
    },
  );
