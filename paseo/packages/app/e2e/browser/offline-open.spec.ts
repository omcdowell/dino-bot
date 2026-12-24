import { appendFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Page, WebSocketRoute } from "@playwright/test";
import { expect, test } from "../support/fixtures";
import { daemonWsRoutePattern } from "../support/helpers/daemon-port";
import { connectPlainJson } from "../support/helpers/plain-json-socket";
import { seedMockAgentWorkspace } from "../support/helpers/mock-agent";
import { connectSeedClient } from "../support/helpers/seed-client";
import { getServerId } from "../support/helpers/server-id";
import { buildHostAgentDetailRoute } from "../../src/utils/host-routes";
import { buildPluginSurfaceRoute } from "../../src/plugins/routes";

// Offline open: opened with no connection, the app shows what it already has (bot list, chats,
// group chats, their text) from the device's cache, and fills in by itself when the connection
// comes back, with no reload. "No connection" here is a link that drops every packet: the socket
// opens and nothing answers, so the app is still connecting and anything shown came from the cache.

const BOTS_PLUGIN = path.resolve(__dirname, "../../../../../plugins/bots");
// Optional: a folder for a screenshot of each screen (before/after evidence).
const SHOTS = process.env.OFFLINE_OPEN_SHOTS?.trim();
const GROUP = { id: "alarm-clock", name: "Alarm Clock" };
const GROUP_TEXT = "The print file is ready and the page waits on your answers.";
const BOTS = [
  { id: "alpha", name: "Alpha", order: 10 },
  { id: "bravo", name: "Bravo", order: 20 },
];

const ledgerTime = (s: number) => `2026-12-19T04:53:${String(s).padStart(2, "0")}.000Z`;
function ledgerLine(line: {
  id: string;
  s: number;
  from: string;
  text: string;
  to?: string[];
  hop?: number;
}) {
  return {
    v: 1,
    id: line.id,
    ts: ledgerTime(line.s),
    group: GROUP.id,
    from: line.from,
    text: line.text,
    to: line.to ?? [],
    hop: line.hop ?? 0,
  };
}
const ledgerPath = (dir: string) => path.join(dir, "rooms", GROUP.id, "room.jsonl");

/** A bots root with two bots and one group with a short ledger; the daemon env that points the plugin at it. */
async function seedBots(dir: string): Promise<Record<string, string>> {
  const bots = path.join(dir, "bots");
  const rooms = path.join(dir, "rooms");
  for (const bot of BOTS) {
    await mkdir(path.join(bots, bot.id), { recursive: true });
    await writeFile(
      path.join(bots, bot.id, ".bot.json"),
      JSON.stringify({ name: bot.name, order: bot.order, icon: "Bot" }),
    );
    await writeFile(path.join(bots, bot.id, ".optchat-profile"), `${bot.id}\n`);
  }
  await writeFile(
    path.join(bots, ".groups.json"),
    JSON.stringify({
      v: 1,
      groups: [{ ...GROUP, members: BOTS.map((bot) => bot.id), leads: ["alpha"] }],
    }),
  );
  const ledger = [
    ledgerLine({
      id: "01M4SSQ44J945KNKPCZP78G8D1",
      s: 10,
      from: "owner",
      text: "Testing the group",
      to: ["alpha"],
    }),
    ledgerLine({
      id: "01M4SSQ44J945KNKPCZP78G8D2",
      s: 20,
      from: "alpha",
      text: GROUP_TEXT,
      hop: 1,
    }),
  ];
  await mkdir(path.join(rooms, GROUP.id), { recursive: true });
  await writeFile(
    path.join(rooms, GROUP.id, "room.jsonl"),
    `${ledger.map((line) => JSON.stringify(line)).join("\n")}\n`,
  );
  const optchat = path.join(dir, "optchat");
  await mkdir(optchat, { recursive: true });
  return {
    PASEO_BOTS_ROOT: bots,
    PASEO_BOTS_ROOMS: rooms,
    OPTCHAT_HOME: optchat,
    XDG_STATE_HOME: path.join(dir, "state"),
    XDG_CONFIG_HOME: path.join(dir, "config"),
  };
}

const botsTest = test.extend<{}, { botsDir: string }>({
  botsDir: [
    async ({ browserName: _browserName }, provide) => {
      const dir = await mkdtemp(path.join(tmpdir(), "paseo-offline-open-"));
      try {
        await provide(dir);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    },
    { scope: "worker" },
  ],
  e2eDaemonEnvironment: [
    async ({ botsDir }, provide) => {
      await provide(await seedBots(botsDir));
    },
    { scope: "worker" },
  ],
  e2eDaemonConfig: [
    async ({ browserName: _browserName }, provide) => {
      await provide({
        version: 1,
        pluginsEnabled: true,
        plugins: { bots: { source: "directory", path: BOTS_PLUGIN, enabled: true } },
      });
    },
    { scope: "worker" },
  ],
});

/** The daemon's socket, switchable: offline, every socket opens and nothing ever answers. */
async function daemonLink(page: Page) {
  let online = true;
  const open = new Set<WebSocketRoute>();
  const hung = new Set<WebSocketRoute>();
  await page.routeWebSocket(daemonWsRoutePattern(), (ws) => {
    if (!online) {
      hung.add(ws);
      return;
    }
    open.add(ws);
    ws.connectToServer();
  });
  const close = (sockets: Set<WebSocketRoute>) => {
    for (const ws of sockets) void ws.close({ code: 1006 }).catch(() => undefined);
    sockets.clear();
  };
  return {
    offline() {
      online = false;
      close(open);
    },
    /** The next sockets hang; the open ones are left to the page (a reload ends them). */
    offlineFromNextSocket() {
      online = false;
    },
    /** The network is back: the sockets that hung die, as they do when a link returns. */
    online() {
      online = true;
      close(hung);
    },
  };
}

/** Whether a host message is the answer to the app's request for the plugin catalogue. */
function isCatalogAnswer(message: string | Buffer): boolean {
  if (typeof message !== "string" || !message.includes("plugin.catalog.get.response")) return false;
  const envelope = JSON.parse(message) as { type?: string; message?: { type?: string } };
  const inner = envelope.type === "session" ? envelope.message : envelope;
  return inner?.type === "plugin.catalog.get.response";
}

/** The daemon's socket with one switch: from `hold()` on, the plugin catalogue is never answered. */
async function catalogHold(page: Page) {
  let holding = false;
  let held = 0;
  await page.routeWebSocket(daemonWsRoutePattern(), (ws) => {
    const server = connectPlainJson(ws);
    ws.onMessage((message) => server.send(message));
    server.onMessage((message) => {
      if (holding && isCatalogAnswer(message)) held += 1;
      else ws.send(message);
    });
  });
  return {
    hold() {
      holding = true;
    },
    held: () => held,
  };
}

/**
 * What the device holds for the app's screens: every plugin and app query kept in localStorage in
 * full, the unload journal, the names and sizes of the other keys, and the ids of the saved rows
 * (chats) in IndexedDB.
 */
async function storedCache(page: Page): Promise<unknown> {
  return page.evaluate(async () => {
    const settle = <T>(request: IDBRequest<T>) =>
      new Promise<T>((resolve, reject) => {
        request.addEventListener("success", () => resolve(request.result));
        request.addEventListener("error", () => reject(request.error));
      });
    const full = /:queries:|query-cache|unload-journal/;
    const kept: Record<string, unknown> = {};
    for (const key of Object.keys(localStorage).sort()) {
      const value = localStorage.getItem(key) ?? "";
      kept[key] = full.test(key) ? JSON.parse(value) : `${value.length} characters`;
    }
    const names = (await indexedDB.databases()).map((database) => database.name);
    let rows: unknown = "no row store";
    if (names.includes("paseo-replica-row-store")) {
      const database = await settle(indexedDB.open("paseo-replica-row-store"));
      try {
        rows = database.objectStoreNames.contains("rows")
          ? await settle(database.transaction("rows").objectStore("rows").getAllKeys())
          : "no rows table";
      } finally {
        database.close();
      }
    }
    return { url: location.href, localStorage: kept, rows };
  });
}

/** The screen as it is now and what the device holds for it, attached to the test's results. */
async function attachEvidence(page: Page, name: string) {
  const info = test.info();
  const file = info.outputPath(`${name.replace(/[^\w-]+/g, "-")}`);
  // What cannot be read is written down or left out: evidence must not replace the failure it is about.
  const screen = await page.screenshot({ path: `${file}.png` }).catch(() => null);
  if (screen)
    await info.attach(`${name}: screen`, { path: `${file}.png`, contentType: "image/png" });
  const stored = await storedCache(page).catch((error: unknown) => ({ unreadable: String(error) }));
  await writeFile(`${file}.json`, JSON.stringify(stored, null, 2));
  await info.attach(`${name}: stored cache`, {
    path: `${file}.json`,
    contentType: "application/json",
  });
}

/** The bots plugin's queries as the device holds them. */
function savedQueries(page: Page): Promise<string> {
  const key = `paseo:plugin-cache:v1:${getServerId()}:queries:bots`;
  return page.evaluate((name) => localStorage.getItem(name) ?? "", key);
}

/** Expects the text on screen; when it is not, attaches the evidence of this screen, then fails. */
async function expectShown(page: Page, text: string, name: string) {
  try {
    await expect(page.getByText(text, { exact: false }).first(), `${name}: ${text}`).toBeVisible(
      SHOWS,
    );
  } catch (error) {
    await attachEvidence(page, name);
    throw error;
  }
}

async function shot(page: Page, name: string) {
  if (!SHOTS) return;
  await page.screenshot({ path: path.join(SHOTS, `${name}.png`) });
}

// Generous per-step budget, the same online and offline: the host is loaded while suites run.
const SHOWS = { timeout: 30_000 };

botsTest.describe("offline open", () => {
  botsTest(
    "opens every screen from the cache with no connection, then fills in when it returns",
    async ({ page, botsDir }) => {
      test.setTimeout(240_000);
      const serverId = getServerId();
      await page.setViewportSize({ width: 390, height: 844 });
      const agentPrompt = "Write a short note about offline reading";
      const botChatPrompt = "Hello Bravo, what is on the list today?";
      const agent = await seedMockAgentWorkspace({
        repoPrefix: "offline-open-",
        title: "Offline agent",
        initialPrompt: agentPrompt,
      });
      const seed = await connectSeedClient();
      const botCwd = path.join(botsDir, "bots", "bravo");
      const created = await seed.createWorkspace({ source: { kind: "directory", path: botCwd } });
      const botChat = await seed.createAgent({
        provider: "mock",
        cwd: botCwd,
        workspaceId: created.workspace!.id,
        title: "Bravo",
        modeId: "load-test",
        model: "e2e-fast-stream",
        labels: { bot: "bravo" },
        initialPrompt: botChatPrompt,
      });
      try {
        const home = buildPluginSurfaceRoute(serverId, "bots", { kind: "surface", id: "home" });
        const group = buildPluginSurfaceRoute(
          serverId,
          "bots",
          { kind: "surface", id: "group" },
          { groupId: GROUP.id, name: GROUP.name },
        );
        // Each screen with the text that proves it shows its content.
        const screens = [
          { name: "1-bots", url: home, marks: ["Bravo", GROUP.name] },
          {
            name: "2-botchat",
            url: buildHostAgentDetailRoute(serverId, botChat.id, created.workspace!.id),
            marks: [botChatPrompt],
          },
          { name: "3-group", url: group, marks: [GROUP_TEXT] },
          {
            name: "4-agent",
            url: buildHostAgentDetailRoute(serverId, agent.agentId, agent.workspaceId),
            marks: [agentPrompt],
          },
        ];
        const link = await daemonLink(page);
        const shows = (text: string) => page.getByText(text, { exact: false }).first();

        // Online: every screen once, so the device caches what it showed. Each is reloaded with
        // no connection as soon as it shows its content (the app closed right after a chat was
        // opened). The browser drops storage writes made while a page unloads, so the screen's
        // copy must be on the device by then, not after a batch delay.
        for (const screen of screens) {
          link.online();
          await page.goto(screen.url);
          for (const mark of screen.marks) await expectShown(page, mark, `${screen.name} online`);
          link.offlineFromNextSocket();
          await page.reload();
          // Soft: a screen that was not saved is reported (and photographed), and the rest still run.
          const failed = test.info().errors.length;
          for (const mark of screen.marks) {
            await expect
              .soft(shows(mark), `${screen.name} reloaded at once: ${mark}`)
              .toBeVisible(SHOWS);
          }
          if (test.info().errors.length > failed) {
            await attachEvidence(page, `${screen.name} reloaded at once`);
          }
          await shot(page, `${screen.name}-reloaded-offline`);
        }
        expect(test.info().errors, "every screen survives a reload right after opening").toEqual(
          [],
        );

        // No connection: each screen opened fresh (a cold start on it) shows its cached content.
        link.offline();
        for (const screen of screens) {
          await page.goto(screen.url);
          for (const mark of screen.marks) await expectShown(page, mark, `${screen.name} offline`);
          await expect(page.getByTestId("group-thread-error")).toHaveCount(0);
          await expect(page.getByTestId("group-list-error")).toHaveCount(0);
          await shot(page, `${screen.name}-offline`);
        }

        // Still offline on the group; a message arrives meanwhile. The connection returns and the
        // screen fills in by itself, with no reload.
        const late = `Back online note ${Date.now()}`;
        await page.goto(group);
        await expect(shows(GROUP_TEXT)).toBeVisible(SHOWS);
        const lateId = `01M4SSQ44J945KNKPCZP78G${String(Date.now() % 1000).padStart(3, "0")}`;
        await appendFile(
          ledgerPath(botsDir),
          `${JSON.stringify(ledgerLine({ id: lateId, s: 30, from: "bravo", text: late, hop: 1 }))}\n`,
        );
        await expect(shows(late)).toHaveCount(0);
        link.online();
        await expect(shows(late), "group fills in when the connection returns").toBeVisible(SHOWS);
        await expect(shows(GROUP_TEXT)).toBeVisible();
        await shot(page, "3-group-back-online");
      } finally {
        await seed.archiveAgent(botChat.id).catch(() => undefined);
        await seed.removeProject(created.workspace!.projectId).catch(() => undefined);
        await seed.close().catch(() => undefined);
        await agent.cleanup();
      }
    },
  );

  // The screens come from the device's copy of the plugin and ask the host for their content as soon
  // as it is connected, so a message can be on screen before the host has sent its plugin catalogue.
  // It must be on the device from then on. The catalogue is held back here, so the order is fixed.
  botsTest(
    "a group opened before the plugin catalogue arrives is there after a reload",
    async ({ page }) => {
      test.setTimeout(180_000);
      const serverId = getServerId();
      await page.setViewportSize({ width: 390, height: 844 });
      const catalog = await catalogHold(page);
      const pluginSurface = (id: string, params?: Record<string, string>) =>
        buildPluginSurfaceRoute(serverId, "bots", { kind: "surface", id }, params);

      // An earlier visit: the plugin and the bots page are on the device, the group is not.
      await page.goto(pluginSurface("home"));
      await expectShown(page, GROUP.name, "home online");
      await expect.poll(() => savedQueries(page), "the group list is saved").toContain(GROUP.name);

      catalog.hold();
      await page.goto(pluginSurface("group", { groupId: GROUP.id, name: GROUP.name }));
      await expectShown(page, GROUP_TEXT, "group online, no catalogue yet");
      await expect
        .poll(catalog.held, "the catalogue was asked for and held back")
        .toBeGreaterThan(0);

      // From here on no socket opens: what the group shows after the reload is the device's copy.
      await page.routeWebSocket(daemonWsRoutePattern(), () => undefined);
      await page.reload();
      await expectShown(page, GROUP_TEXT, "group reloaded with no connection");
    },
  );
});
