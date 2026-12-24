import { appendFile, mkdir } from "node:fs/promises";
import path from "node:path";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import type { Page } from "@playwright/test";
import { expect, test } from "../support/fixtures";
import {
  answer,
  createBotHistoryLab,
  ENGINES,
  messagesOf,
  PI_OTHER_PROVIDER,
  question,
  readHistory,
  restartDaemon,
  RUNS,
  TURNS,
  type BotHistoryLab,
  type EngineName,
} from "../support/helpers/bot-history";
import { connectDaemonClient } from "../support/helpers/daemon-client-loader";
import { openAgentRoute } from "../support/helpers/mock-agent";

// A bot's chat shows the bot's whole history, whatever engine, provider or model it runs on and
// whatever was switched, updated, reloaded or restarted: the newest message on opening, older ones
// on scrolling up, back to the first, each once and in order.

// Optional: a folder for the measured table (rows.jsonl) and a screenshot of each row.
const OUT = process.env.BOT_HISTORY_OUT?.trim();

const historyTest = test.extend<{ daemon: DaemonClient }, { lab: BotHistoryLab }>({
  lab: [
    async ({ browserName: _browserName }, provide) => {
      const lab = await createBotHistoryLab(["route", ...ENGINES]);
      try {
        await provide(lab);
      } finally {
        await lab.close();
      }
    },
    { scope: "worker" },
  ],
  e2eDaemonEnvironment: [
    async ({ lab }, provide) => {
      await provide(lab.environment);
    },
    { scope: "worker" },
  ],
  e2eDaemonConfig: [
    async ({ lab }, provide) => {
      await provide(lab.daemonConfig);
    },
    { scope: "worker" },
  ],
  daemon: async ({ e2eWorker }, provide) => {
    void e2eWorker;
    const client = await connectDaemonClient<DaemonClient>({ clientIdPrefix: "bot-history" });
    const projects = async () =>
      new Set((await client.fetchWorkspaces()).entries.map((workspace) => workspace.projectId));
    const before = await projects();
    try {
      await provide(client);
    } finally {
      // Opening a bot's chat makes its folder a project.
      for (const id of await projects()) if (!before.has(id)) await client.removeProject(id);
      await client.close();
    }
  },
});

async function bots<T>(daemon: DaemonClient, method: string, input: object): Promise<T> {
  return (await daemon.invokePluginRpc("bots", `bots.${method}`, input)) as T;
}

async function openChat(daemon: DaemonClient, bot: string): Promise<string> {
  return (await bots<{ agentId: string }>(daemon, "open", { botId: bot })).agentId;
}

async function setRun(daemon: DaemonClient, bot: string, provider: string): Promise<void> {
  await bots(daemon, "set-chat", { botId: bot, chat: { provider } });
}

/** Opens the bot's current chat fresh and checks that it holds all of `expected`. */
async function check(
  page: Page,
  daemon: DaemonClient,
  row: { name: string; bot: string; expected?: string[]; reloadPage?: boolean },
): Promise<void> {
  const expected = row.expected ?? messagesOf(TURNS);
  const agentId = await openChat(daemon, row.bot);
  if (row.reloadPage) {
    await page.reload();
  } else {
    const agent = (await daemon.fetchAgent({ agentId }))?.agent;
    await openAgentRoute(page, { agentId, workspaceId: agent!.workspaceId! });
  }
  const shown = await readHistory(page, expected);
  if (OUT) {
    await mkdir(OUT, { recursive: true });
    const line = { row: row.name, of: expected.length, ...shown, gaps: shown.gaps.length };
    await appendFile(path.join(OUT, "rows.jsonl"), `${JSON.stringify(line)}\n`);
    await page.screenshot({ path: path.join(OUT, `${row.name.replace(/[^a-z0-9]+/gi, "-")}.png`) });
  }
  expect.soft(shown, row.name).toMatchObject({
    shown: expected.length,
    oldest: expected[0],
    newest: expected.at(-1),
    gaps: [],
    duplicates: [],
    ordered: true,
  });
}

// Every engine to every other one, in one walk.
const WALK: EngineName[] = [
  "pi",
  "codex",
  "pi",
  "claude",
  "pi",
  "agy",
  "codex",
  "claude",
  "codex",
  "agy",
  "claude",
  "agy",
  "pi",
];

historyTest.describe("bot chat history", () => {
  // The engines do not touch each other's bots, and every worker has a daemon and bots of its own.
  historyTest.describe.configure({ mode: "parallel" });

  historyTest("after a switch to a model of another engine", async ({ page, daemon }) => {
    historyTest.setTimeout(600_000);
    await setRun(daemon, "route", RUNS[WALK[0]!][0]);
    for (let i = 1; i < WALK.length; i += 1) {
      const [from, to] = [WALK[i - 1]!, WALK[i]!];
      await setRun(daemon, "route", RUNS[to][0]);
      await check(page, daemon, { name: `${from} to ${to}`, bot: "route" });
    }
  });

  for (const engine of ENGINES) {
    historyTest(
      `on ${engine}, through changes that keep the engine`,
      async ({ page, daemon, lab }) => {
        historyTest.setTimeout(600_000);
        const bot = engine;
        let turns = TURNS;
        const row = (name: string, reloadPage = false) =>
          check(page, daemon, {
            name: `${engine}: ${name}`,
            bot,
            expected: messagesOf(turns),
            reloadPage,
          });

        await setRun(daemon, bot, RUNS[engine][0]);
        await row("opened");
        if (engine === "pi") {
          // The faked CLIs answer no messages; pi runs for real against a local model server.
          const agentId = await openChat(daemon, bot);
          for (; turns < TURNS + 3; turns += 1) {
            await daemon.sendMessage(agentId, `Question ${question(turns + 1)}: and now?`);
            await daemon.waitForFinish(agentId, 60_000);
          }
          await expect(page.getByText(answer(turns)).first()).toBeVisible();
          await row("after new messages");
        }
        await setRun(daemon, bot, RUNS[engine][1]);
        await row("another model of the engine");
        if (engine === "pi") {
          await setRun(daemon, bot, PI_OTHER_PROVIDER);
          await row("another provider in pi");
        }
        await lab.updateClis();
        await daemon.refreshProvidersSnapshot();
        await row("provider updated and refreshed");
        await row("app reloaded", true);
        await daemon.refreshAgent(await openChat(daemon, bot));
        await row("agent reloaded");
        await daemon.reloadPlugin("bots");
        await row("DinoBot plugin updated");
        await restartDaemon(daemon);
        await row("daemon restarted");
        await bots(daemon, "new-chat", { botId: bot });
        await row("New chat");
      },
    );
  }
});
