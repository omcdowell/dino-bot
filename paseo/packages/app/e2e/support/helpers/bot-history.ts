import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { pathToFileURL } from "node:url";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { expect, type Page } from "@playwright/test";

/**
 * A bot with a long OptChat log, on the real bots plugin, whose chat a browser test reads back.
 *
 * What is real: the daemon, the bots plugin with its four engine providers, OptChat on pi (from
 * optchat/node_modules) and the log format. What is faked, so nothing signs in or costs money: the
 * `codex`, `agy` and `claude` commands (version, sign-in and model list only; a bot's chat opens
 * without starting its engine) and pi's model server (OpenAI-compatible, answers at once).
 */
const REPO = path.resolve(__dirname, "../../../../../..");
export const BOTS_PLUGIN = path.join(REPO, "plugins/bots");
const OPTCHAT = path.join(REPO, "optchat");
const CLIENT = path.join(REPO, "paseo/packages/client/dist/daemon-client.js");

export type EngineName = "pi" | "codex" | "claude" | "agy";
export const ENGINES: EngineName[] = ["pi", "codex", "claude", "agy"];
/** Two models of each engine: the first is the one a bot starts on, the second a switch within it. */
export const RUNS: Record<EngineName, [string, string]> = {
  pi: ["optchat/fake-a/model-1", "optchat/fake-a/model-2"],
  codex: ["optchat-codex/gpt-fake-1", "optchat-codex/gpt-fake-2"],
  claude: ["optchat-cc/opus", "optchat-cc/sonnet"],
  agy: ["optchat-agy/gemini-fake-1", "optchat-agy/gemini-fake-2"],
};
/** The same model from another provider inside pi. */
export const PI_OTHER_PROVIDER = "optchat/fake-b/model-1";

/** Turns in a seeded log. Each is four entries: a question, a tool call, its result, an answer. */
export const TURNS = Number(process.env.BOT_HISTORY_TURNS ?? 150);
const pad = (n: number) => String(n).padStart(3, "0");
export const question = (n: number) => `HM-q-${pad(n)}`;
export const answer = (n: number) => `HM-a-${pad(n)}`;
/** Every message of `turns` turns, oldest first. */
export function messagesOf(turns: number): string[] {
  return Array.from({ length: turns }, (_unused, i) => [question(i + 1), answer(i + 1)]).flat();
}

/** When the log begins; its entries are a minute apart. */
export const SEED_START = Date.parse("2026-12-01T08:00:00.000Z");

/** The log's lines as OptChat writes them (optchat/src/memory.ts append). */
function logLines(turns: number): string {
  const entries: Array<{ kind: string; text: string }> = [];
  for (let n = 1; n <= turns; n += 1) {
    entries.push(
      { kind: "user", text: `Question ${question(n)}: how is the clock doing?` },
      { kind: "tool", text: `Bash {"command":"echo check-${pad(n)}"}` },
      { kind: "echo", text: `Bash: check-${pad(n)}` },
      { kind: "talk", text: `Answer ${answer(n)}: it is on time.` },
    );
  }
  return lines(
    entries.map((entry, i) => ({
      i,
      kind: entry.kind,
      text: entry.text,
      date: new Date(SEED_START + i * 60_000).toISOString(),
      size: entry.text.length,
    })),
  );
}

/** Every summary of the log, so that opening the profile leaves nothing for a compactor to do. */
function treeLines(entries: number): string {
  const nodes: Array<{ l: number; i: number; text: string }> = [];
  for (let l = 0; 2 ** l <= entries; l += 1) {
    for (let i = 0; (i + 1) * 2 ** l <= entries; i += 1) {
      nodes.push({ l, i, text: `part ${l}.${i}` });
    }
  }
  return lines(nodes);
}

const lines = (values: unknown[]) => `${values.map((v) => JSON.stringify(v)).join("\n")}\n`;

async function script(file: string, body: string): Promise<string> {
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, `#!${process.execPath}\n${body}`, { mode: 0o755 });
  return file;
}

export interface BotHistoryLab {
  dir: string;
  environment: Record<string, string>;
  daemonConfig: {
    version: 1;
    pluginsEnabled: true;
    plugins: { bots: { source: "directory"; path: string; enabled: true } };
    agents: {
      providers: {
        optchat: {
          extends: "pi";
          label: string;
          command: string[];
          options: Record<string, unknown>;
        };
      };
    };
  };
  /** Installs another version of the faked CLIs, with one more model each. */
  updateClis(): Promise<void>;
  close(): Promise<void>;
}

/** A bots root with one bot per name, each with the same long log; the daemon config and env for it. */
export async function createBotHistoryLab(bots: string[]): Promise<BotHistoryLab> {
  // Short, wherever the repository or TMPDIR is: a profile's socket (<dir>/o/profiles/<bot>/lock.sock) may
  // have a path of 103 bytes on macOS and 107 on Linux. Resolved, because /tmp is a link on macOS.
  const dir = await mkdtemp(path.join(await realpath("/tmp"), "bot-history-"));
  const models = await startModelServer();
  const botsRoot = path.join(dir, "bots");
  const optchatHome = path.join(dir, "o");
  const piDir = path.join(dir, "pi");
  const compactor = { provider: "fake-a", model: "model-1", thinking: "off" };
  for (const bot of bots) {
    const folder = path.join(botsRoot, bot);
    const profile = path.join(optchatHome, "profiles", bot);
    await mkdir(folder, { recursive: true });
    await mkdir(path.join(profile, "main"), { recursive: true });
    await mkdir(path.join(profile, "tree"), { recursive: true });
    await writeFile(path.join(folder, ".bot.json"), JSON.stringify({ name: bot, icon: "Bot" }));
    await writeFile(path.join(folder, ".optchat-profile"), `${bot}\n`);
    await writeFile(path.join(profile, "config.json"), JSON.stringify({ compactor }));
    await writeFile(path.join(profile, "AGENTS.md"), `# ${bot}\n`);
    await writeFile(path.join(profile, "main", "2026-12-01.jsonl"), logLines(TURNS));
    await writeFile(path.join(profile, "tree", "2026-12-01.jsonl"), treeLines(TURNS * 4));
  }
  const provider = {
    baseUrl: `${models.url}/v1`,
    api: "openai-completions",
    apiKey: "none",
    models: [{ id: "model-1" }, { id: "model-2" }],
  };
  await mkdir(piDir, { recursive: true });
  await writeFile(
    path.join(piDir, "models.json"),
    JSON.stringify({ providers: { "fake-a": provider, "fake-b": provider } }),
  );
  const bin = path.join(dir, "bin");
  const writeClis = async (version: number) => {
    const ids = Array.from({ length: version + 1 }, (_unused, i) => i + 1);
    await script(path.join(bin, "codex"), codexSource(version, ids));
    await script(path.join(bin, "agy"), agySource(version, ids));
    await script(path.join(bin, "claude"), claudeSource(version));
  };
  await writeClis(1);
  // The bots plugin reloads a new chat through the paseo CLI beside the daemon, which a source
  // checkout does not build. This one sends the daemon the same request (`paseo agent reload`).
  await script(path.join(dir, "cli/bin/paseo"), reloadSource());
  await writeFile(path.join(dir, "cli/package.json"), JSON.stringify({ type: "module" }));

  // Nothing of the person or agent running the suite: their sign-ins, bots, terminal or proxy.
  const environment: Record<string, string> = {};
  for (const name of Object.keys(process.env)) {
    if (/^(ANTHROPIC|CLAUDE|CODEX|AGY|HERDR|DINOBOT|OPTCHAT|BOTS|PI|OPENAI|GEMINI)_/.test(name)) {
      environment[name] = "";
    }
  }
  Object.assign(environment, {
    HOME: path.join(dir, "home"),
    DINOBOT_HOME: path.join(dir, "dinobot"),
    PASEO_BOTS_ROOT: botsRoot,
    PASEO_BOTS_ROOMS: path.join(dir, "rooms"),
    PASEO_CLI_DIST: path.join(dir, "cli/dist"),
    OPTCHAT_HOME: optchatHome,
    PI_CODING_AGENT_DIR: piDir,
    XDG_STATE_HOME: path.join(dir, "state"),
    XDG_CONFIG_HOME: path.join(dir, "config"),
    CODEX_BIN: path.join(bin, "codex"),
    AGY_BIN: path.join(bin, "agy"),
    DINOBOT_CLAUDE_BIN: path.join(bin, "claude"),
  });
  await mkdir(environment.HOME!, { recursive: true });

  return {
    dir,
    environment,
    daemonConfig: {
      version: 1,
      pluginsEnabled: true,
      plugins: { bots: { source: "directory", path: BOTS_PLUGIN, enabled: true } },
      agents: {
        providers: {
          optchat: {
            extends: "pi",
            label: "OptChat",
            command: [
              process.execPath,
              path.join(OPTCHAT, "node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js"),
              "-e",
              path.join(OPTCHAT, "src/index.ts"),
            ],
            options: { rpcTimeoutMs: 300_000 },
          },
        },
      },
    },
    updateClis: () => writeClis(2),
    close: async () => {
      await models.close();
      await rm(dir, { recursive: true, force: true });
    },
  };
}

function codexSource(version: number, ids: number[]): string {
  const models = ids.map((n) => ({
    id: `gpt-fake-${n}`,
    model: `gpt-fake-${n}`,
    displayName: `GPT Fake ${n}`,
    isDefault: n === 1,
    supportedReasoningEfforts: [{ reasoningEffort: "medium" }],
    defaultReasoningEffort: "medium",
  }));
  return `
if (process.argv.includes("--version")) { console.log("codex-cli 0.18${version}.0"); process.exit(0); }
const models = ${JSON.stringify(models)};
require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
  const m = JSON.parse(line);
  if (m.id === undefined) return;
  const result = { initialize: { userAgent: "fake-codex" }, "model/list": { data: models, nextCursor: null } }[m.method];
  const reply = result ? { result } : { error: { code: -32601, message: "not in this fake: " + m.method } };
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, ...reply }) + "\\n");
}).on("close", () => process.exit(0));
`;
}

function agySource(version: number, ids: number[]): string {
  const models = ids.map((n) => `gemini-fake-${n}\tGemini Fake ${n}`).join("\n");
  return `
const [first] = process.argv.slice(2);
if (first === "--version") console.log("9.${version}.0");
else if (first === "models") console.log(${JSON.stringify(models)});
else { console.error("not in this fake: " + first); process.exit(1); }
`;
}

function claudeSource(version: number): string {
  return `
const [first] = process.argv.slice(2);
if (first === "--version") console.log("9.${version}.0 (Claude Code)");
else if (first === "auth") console.log(JSON.stringify({ loggedIn: true, authMethod: "claude.ai", subscriptionType: "max" }));
else { console.error("not in this fake: " + first); process.exit(1); }
`;
}

function reloadSource(): string {
  return `
import { DaemonClient } from ${JSON.stringify(pathToFileURL(CLIENT).href)};
const [, , noun, verb, id] = process.argv;
if (noun !== "agent" || verb !== "reload") throw new Error("not in this fake: " + noun + " " + verb);
const client = new DaemonClient({
  url: "ws://" + process.env.PASEO_LISTEN + "/ws",
  clientId: "bot-history-reload-" + process.pid,
  clientType: "cli",
  webSocketFactory: (url) => new WebSocket(url),
});
await client.connect();
await client.refreshAgent(id);
await client.close();
`;
}

/** An OpenAI-compatible server: "Question HM-q-151" is answered "Answer HM-a-151". */
async function startModelServer(): Promise<{ url: string; close(): Promise<void> }> {
  const server = http.createServer((request, response) => {
    let body = "";
    request.on("data", (chunk: Buffer) => (body += chunk.toString("utf8")));
    request.on("end", () => {
      const asked = [...body.matchAll(/HM-q-(\d+)/g)].at(-1)?.[1];
      const text = asked ? `Answer HM-a-${asked}: it is on time.` : "Nothing to add.";
      const chunk = (delta: object, finish: string | null) =>
        `data: ${JSON.stringify({
          id: "fake",
          object: "chat.completion.chunk",
          created: 1,
          model: "fake",
          choices: [{ index: 0, delta, finish_reason: finish }],
        })}\n\n`;
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.write(chunk({ role: "assistant", content: text }, null));
      response.end(`${chunk({}, "stop")}data: [DONE]\n\n`);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

/** Restarts the daemon's worker and returns once the new one answers. */
export async function restartDaemon(daemon: DaemonClient): Promise<void> {
  const before = (await daemon.getDaemonStatus()).pid;
  await daemon.restartServer("bot history test");
  await expect
    .poll(async () => (await daemon.getDaemonStatus().catch(() => null))?.pid ?? before, {
      timeout: 90_000,
    })
    .not.toBe(before);
}

export interface ShownHistory {
  /** Messages on screen or loaded when the chat first showed its newest one. */
  onOpen: number;
  /** Distinct messages seen on the way from the newest to the top. */
  shown: number;
  oldest: string | null;
  newest: string | null;
  /** Messages never shown between the oldest and the newest one seen. */
  gaps: string[];
  /** Messages in the chat twice at once. */
  duplicates: string[];
  /** Whether they were always in the order they were said. */
  ordered: boolean;
  /** Whether the chat still says that it is loading older messages when nothing more comes. */
  loading: boolean;
  /** The longest that a scroll at the top waited for the next messages that did come. */
  longestWaitMs: number;
}

/** The messages in the transcript now, from top to bottom, as the browser laid them out. */
function visibleMessages(page: Page): Promise<string[]> {
  return page.evaluate(() => {
    const chat = [...document.querySelectorAll('[data-testid="agent-chat-scroll"]')].find(
      (element) => element.getClientRects().length > 0,
    );
    if (!chat) return [];
    const found: Array<{ top: number; left: number; id: string }> = [];
    const walker = document.createTreeWalker(chat, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      for (const match of (node.nodeValue ?? "").matchAll(/HM-[qa]-\d+/g)) {
        const range = document.createRange();
        range.setStart(node, match.index);
        range.setEnd(node, match.index + match[0].length);
        const box = range.getBoundingClientRect();
        if (box.height > 0) found.push({ top: box.top, left: box.left, id: match[0] });
      }
    }
    return found.sort((a, b) => a.top - b.top || a.left - b.left).map((entry) => entry.id);
  });
}

const SCROLL_STEP = 350;
/** How long the top of the chat is given to load older messages, scrolling on meanwhile. */
const OLDER_WAIT_MS = 20_000;

/** One wheel step up, and the frames it takes to show. */
async function scrollUp(page: Page): Promise<void> {
  const chat = page.locator('[data-testid="agent-chat-scroll"]:visible').first();
  await chat.hover();
  // Less than the chat is high, so that every message passes through the window.
  await page.mouse.wheel(0, -SCROLL_STEP);
  await page.evaluate(
    () =>
      new Promise<void>((resolve) => {
        requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
      }),
  );
}

async function until(check: () => Promise<boolean>, timeout: number): Promise<boolean> {
  const end = Date.now() + timeout;
  for (;;) {
    if (await check()) return true;
    if (Date.now() > end) return false;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

/**
 * Reads the open chat as a person does: its newest message, then up to the start. `expected` is
 * every message of the bot, oldest first. The waits are how long a missing message is given to come.
 */
export async function readHistory(page: Page, expected: string[]): Promise<ShownHistory> {
  const place = new Map(expected.map((id, i) => [id, i]));
  const seen = new Set<string>();
  const duplicates = new Set<string>();
  let ordered = true;
  const look = async () => {
    const ids = await visibleMessages(page);
    const before = seen.size;
    ids.forEach((id, i) => {
      if (ids.indexOf(id) !== i) duplicates.add(id);
      else if (i > 0 && (place.get(ids[i - 1]!) ?? -1) > (place.get(id) ?? -1)) ordered = false;
      seen.add(id);
    });
    return seen.size > before;
  };
  await until(async () => {
    await look();
    return seen.has(expected.at(-1)!);
  }, 15_000);
  const onOpen = seen.size;
  const chat = page.locator('[data-testid="agent-chat-scroll"]:visible').first();
  let longestWaitMs = 0;
  while (seen.size > 0 && !seen.has(expected[0]!)) {
    const from = Date.now();
    let moving = true;
    // A screen of tool calls or a page on its way adds nothing at once: only the top, tried for the
    // whole wait, is the end.
    while (moving && !(await look())) {
      await scrollUp(page);
      const top = await chat.evaluate((element) => element.scrollTop);
      moving = top > 0 || Date.now() - from < OLDER_WAIT_MS;
    }
    if (!moving) break;
    longestWaitMs = Math.max(longestWaitMs, Date.now() - from);
  }
  const loading = await page.getByTestId("load-older-history-spinner").first().isVisible();
  const indexes = [...seen].map((id) => place.get(id) ?? -1).sort((a, b) => a - b);
  const first = indexes[0] ?? 0;
  const last = indexes.at(-1) ?? -1;
  return {
    onOpen,
    shown: seen.size,
    oldest: seen.size ? (expected[first] ?? null) : null,
    newest: seen.size ? (expected[last] ?? null) : null,
    gaps: expected.slice(first, last + 1).filter((id) => !seen.has(id)),
    duplicates: [...duplicates],
    ordered,
    loading,
    longestWaitMs,
  };
}
