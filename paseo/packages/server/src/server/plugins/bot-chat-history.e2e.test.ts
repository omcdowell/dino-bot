import { mkdir, writeFile } from "node:fs/promises";
import { createServer, type AddressInfo } from "node:net";
import path from "node:path";
import { afterAll, beforeAll, expect, test, vi } from "vitest";
import {
  answer,
  createBotHistoryLab,
  ENGINES,
  PI_OTHER_PROVIDER,
  question,
  RUNS,
  SEED_START,
  TURNS,
  type BotHistoryLab,
  type EngineName,
} from "../../../../app/e2e/support/helpers/bot-history.js";
import { DaemonClient } from "../test-utils/daemon-client.js";
import { createTestPaseoDaemon, type TestPaseoDaemon } from "../test-utils/paseo-daemon.js";

// The daemon has a bot's whole history in its chat, whatever engine, provider or model the bot runs
// on and whatever was switched, updated, reloaded or restarted. The browser spec over the same table
// is packages/app/e2e/browser/bot-chat-history.spec.ts.

/** Every pair of engines, each switched there and back on a bot of its own. */
const PAIRS = ENGINES.flatMap((from, i) => ENGINES.slice(i + 1).map((to) => [from, to] as const));

/** How long a chat is given to fill; a complete one is taken as soon as it is there. */
const FILL_MS = 10_000;

let lab: BotHistoryLab;
let daemon: TestPaseoDaemon;
let client: DaemonClient;
let port: number;
const savedEnv = new Map<string, string | undefined>();

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const found = (server.address() as AddressInfo).port;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return found;
}

async function start(): Promise<void> {
  const config = lab.daemonConfig;
  daemon = await createTestPaseoDaemon({
    paseoHomeRoot: lab.dir,
    staticDir: path.join(lab.dir, "static"),
    cleanup: false,
    listenPort: port,
    agentClients: {},
    pluginsEnabled: true,
    plugins: config.plugins,
    providerOverrides: config.agents.providers,
  });
  client = new DaemonClient({ url: `ws://127.0.0.1:${daemon.port}/ws`, appVersion: "0.4.0" });
  await client.connect();
  await pluginRunning();
}

async function pluginRunning(): Promise<void> {
  await vi.waitFor(
    async () => {
      const plugin = (await client.listPlugins()).find((p) => p.id === "bots");
      expect(plugin?.status).toBe("running");
    },
    { timeout: 60_000, interval: 100 },
  );
}

beforeAll(async () => {
  lab = await createBotHistoryLab([...ENGINES, ...PAIRS.map((pair) => pair.join("-"))]);
  port = await freePort();
  // The bots plugin and the engines read the environment of the daemon, which is this process.
  const environment = { ...lab.environment, PASEO_LISTEN: `127.0.0.1:${port}` };
  for (const [name, value] of Object.entries(environment)) {
    savedEnv.set(name, process.env[name]);
    process.env[name] = value;
  }
  await mkdir(path.join(lab.dir, ".paseo"), { recursive: true });
  await writeFile(path.join(lab.dir, ".paseo/config.json"), JSON.stringify(lab.daemonConfig));
  await start();
}, 120_000);

afterAll(async () => {
  await client?.close().catch(() => undefined);
  await daemon?.close();
  await lab?.close();
  for (const [name, value] of savedEnv) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
}, 60_000);

async function bots<T>(method: string, input: object): Promise<T> {
  return (await client.invokePluginRpc("bots", `bots.${method}`, input)) as T;
}

async function openChat(bot: string): Promise<string> {
  return (await bots<{ agentId: string }>("open", { botId: bot })).agentId;
}

async function setRun(bot: string, provider: string): Promise<void> {
  await bots("set-chat", { botId: bot, chat: { provider } });
}

const checkOf = (n: number) => `check-${String(n).padStart(3, "0")}`;

/** The seeded history as a chat should hold it: each message and tool call, with its time. */
const SEEDED = Array.from({ length: TURNS }, (_unused, k) => {
  const at = (entry: number) => new Date(SEED_START + (k * 4 + entry) * 60_000).toISOString();
  const n = k + 1;
  return [`${at(0)} ${question(n)}`, `${at(1)} tool ${checkOf(n)}`, `${at(3)} ${answer(n)}`];
}).flat();

/** What the bot's chat gives back up to its start, oldest first, in SEEDED's form; `live` turns have no fixed time. */
async function history(bot: string): Promise<string[]> {
  const agentId = await openChat(bot);
  // The daemon holds the newest rows and reads older ones from the log, page by page, when asked.
  let page = await client.fetchAgentTimeline(agentId, { direction: "tail", limit: 0 });
  const entries = [...page.entries];
  while (page.hasOlder && page.startCursor) {
    page = await client.fetchAgentTimeline(agentId, {
      direction: "before",
      cursor: page.startCursor,
      limit: 100,
    });
    entries.unshift(...page.entries);
  }
  const held: string[] = [];
  for (const { item, timestamp } of entries) {
    const id =
      item.type === "user_message" || item.type === "assistant_message"
        ? /HM-[qa]-\d+/.exec(item.text)?.[0]
        : item.type === "tool_call" && `tool ${/check-\d+/.exec(JSON.stringify(item.detail))?.[0]}`;
    if (!id) continue;
    const seeded = id.startsWith("tool") || Number(id.slice(-3)) <= TURNS;
    held.push(seeded ? `${new Date(timestamp).toISOString()} ${id}` : id);
  }
  return held;
}

/** One row of the table: a complete chat passes, else the test fails with what is missing. */
async function row(name: string, bot: string, live: string[] = []): Promise<void> {
  const expected = [...SEEDED, ...live];
  const end = Date.now() + FILL_MS;
  let held = await history(bot);
  while (held.join() !== expected.join() && Date.now() < end) {
    await new Promise((resolve) => setTimeout(resolve, 100));
    held = await history(bot);
  }
  const holds = new Set(held);
  expect
    .soft(
      {
        held: `${held.length} of ${expected.length}`,
        oldest: held[0],
        newest: held.at(-1),
        missing: expected.filter((entry) => !holds.has(entry)).length,
        twice: held.length - holds.size,
        inOrder: held.join() === expected.filter((entry) => holds.has(entry)).join(),
      },
      name,
    )
    .toEqual({
      held: `${expected.length} of ${expected.length}`,
      oldest: expected[0],
      newest: expected.at(-1),
      missing: 0,
      twice: 0,
      inOrder: true,
    });
}

test("a switch to a model of another engine keeps the history", async () => {
  await Promise.all(
    PAIRS.map(async ([from, to]) => {
      const bot = `${from}-${to}`;
      await setRun(bot, RUNS[from][0]);
      await setRun(bot, RUNS[to][0]);
      await row(`${from} to ${to}`, bot);
      await setRun(bot, RUNS[from][0]);
      await row(`${to} to ${from}`, bot);
    }),
  );
}, 240_000);

test("changes that keep the engine keep the history", async () => {
  const live: Record<EngineName, string[]> = { pi: [], codex: [], claude: [], agy: [] };
  const all = (name: string, engines: EngineName[] = ENGINES) =>
    Promise.all(engines.map((engine) => row(`${engine}: ${name}`, engine, live[engine])));
  const eachBot = (step: (engine: EngineName) => Promise<unknown>) =>
    Promise.all(ENGINES.map(step));

  await eachBot((engine) => setRun(engine, RUNS[engine][0]));
  await all("opened");

  // The faked CLIs answer no messages; pi runs for real against a local model server.
  const n = TURNS + 1;
  const pi = await openChat("pi");
  await client.sendMessage(pi, `Question ${question(n)}: and now?`);
  await client.waitForFinish(pi, 60_000);
  live.pi = [question(n), answer(n)];
  await all("after a new message", ["pi"]);

  await eachBot((engine) => setRun(engine, RUNS[engine][1]));
  await all("another model of the engine");
  await setRun("pi", PI_OTHER_PROVIDER);
  await all("another provider in pi", ["pi"]);

  await lab.updateClis();
  await client.refreshProvidersSnapshot();
  await all("provider updated and refreshed");

  await eachBot(async (engine) => client.refreshAgent(await openChat(engine)));
  await all("agent reloaded");

  await client.reloadPlugin("bots");
  await pluginRunning();
  await all("DinoBot plugin updated");

  await client.close();
  await daemon.close();
  await start();
  await all("daemon restarted");

  await eachBot((engine) => bots("new-chat", { botId: engine }));
  // Only the log carries a live turn into a new chat, with the time it was logged at.
  await all("New chat");
}, 480_000);
