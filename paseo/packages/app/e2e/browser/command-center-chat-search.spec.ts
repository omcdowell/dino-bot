import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import type { Page } from "@playwright/test";
import { test, expect } from "../support/fixtures";
import { openCommandCenter } from "../support/helpers/command-center";
import { connectDaemonClient } from "../support/helpers/daemon-client-loader";
import { openAgentRoute } from "../support/helpers/mock-agent";
import { seedWorkspace, type SeededWorkspace } from "../support/helpers/seed-client";

// The Command Center finds a bot chat by a word that is only in an archived chat's messages. The
// daemon reads that chat's pi session file; the app never loads its history to search it.

const PROVIDER = "chat-search-pi";
const MODEL = "pi-chat-model";
const SHOT_DIR = process.env.CHAT_SEARCH_SHOT_DIR;
const ARCHIVED_ONLY_WORD = "quokka";
// CHAT_SEARCH_PHONE=1 runs at an iPhone's size, where the sheet takes the compact layout.
const PHONE = process.env.CHAT_SEARCH_PHONE === "1";

test.use({
  e2eDaemonConfig: {
    version: 1,
    agents: {
      providers: {
        claude: { enabled: false },
        codex: { enabled: false },
        copilot: { enabled: false },
        omp: { enabled: false },
        opencode: { enabled: false },
        pi: { enabled: false },
        [PROVIDER]: {
          extends: "pi",
          label: "Pi chats",
          description: "Pi chat search test provider",
          enabled: true,
          command: [process.execPath, path.resolve("e2e/fixtures/fake-pi-chat-rpc.mjs")],
          models: [{ id: MODEL, label: "Pi chat", description: "Answers nothing" }],
        },
      },
    },
  },
});

async function shot(page: Page, name: string): Promise<void> {
  if (!SHOT_DIR) return;
  await mkdir(SHOT_DIR, { recursive: true });
  await page.screenshot({ path: path.join(SHOT_DIR, PHONE ? `phone-${name}` : name) });
}

/** The compact layout keeps its sidebar, with the search button, in a drawer behind the menu. */
async function openCommandCenterFromDrawer(page: Page) {
  await page.locator('[data-testid="menu-button"]:visible').first().click();
  return await openCommandCenter(page);
}

function piSession(texts: Array<["user" | "assistant", string]>): string {
  const at = "2026-11-20T10:00:00.000Z";
  const lines: unknown[] = [{ type: "session", version: 3, id: "s", timestamp: at, cwd: "." }];
  texts.forEach(([role, text], index) => {
    lines.push({
      type: "message",
      id: `m${index}`,
      parentId: index === 0 ? null : `m${index - 1}`,
      timestamp: at,
      message:
        role === "user" ? { role, content: text } : { role, content: [{ type: "text", text }] },
    });
  });
  return lines.map((line) => `${JSON.stringify(line)}\n`).join("");
}

interface ChatSearchSeed {
  archivedId: string;
  activeId: string;
  active: SeededWorkspace;
  cleanup(): Promise<void>;
}

async function seedChats(): Promise<ChatSearchSeed> {
  const archived = await seedWorkspace({ repoPrefix: "chat-search-tweety-", git: false });
  const active = await seedWorkspace({ repoPrefix: "chat-search-kitchen-", git: false });
  const client = await connectDaemonClient<DaemonClient>({ clientIdPrefix: "chat-search" });
  const cleanup = async () => {
    await client.close();
    await archived.cleanup();
    await active.cleanup();
  };
  try {
    await writeFile(
      path.join(archived.repoPath, "pi-session.jsonl"),
      piSession([
        ["user", "Where did we land on the zoo trip?"],
        ["assistant", `We picked the ${ARCHIVED_ONLY_WORD} enclosure first, then lunch.`],
      ]),
    );
    await writeFile(
      path.join(active.repoPath, "pi-session.jsonl"),
      piSession([["user", "add marmalade to the list"]]),
    );
    const old = await client.createAgent({
      provider: PROVIDER,
      model: MODEL,
      cwd: archived.repoPath,
      workspaceId: archived.workspaceId,
      title: "Zoo trip planning",
      labels: { bot: "tweety-bird" },
    });
    await client.archiveAgent(old.id);
    const current = await client.createAgent({
      provider: PROVIDER,
      model: MODEL,
      cwd: active.repoPath,
      workspaceId: active.workspaceId,
      title: "Groceries",
      labels: { bot: "kitchen-bot" },
    });
    return { archivedId: old.id, activeId: current.id, active, cleanup };
  } catch (error) {
    await cleanup();
    throw error;
  }
}

test.describe("Command Center chat search", () => {
  let seed: ChatSearchSeed | null = null;
  test.afterEach(async () => {
    await seed?.cleanup();
    seed = null;
  });

  test("finds an archived chat by its message text and opens it", async ({ page }) => {
    test.setTimeout(150_000);
    seed = await seedChats();
    await page.setViewportSize(PHONE ? { width: 390, height: 844 } : { width: 1280, height: 860 });
    await openAgentRoute(page, { workspaceId: seed.active.workspaceId, agentId: seed.activeId });
    const panel = PHONE ? await openCommandCenterFromDrawer(page) : await openCommandCenter(page);
    await page.keyboard.type(ARCHIVED_ONLY_WORD);

    const serverId = process.env.E2E_SERVER_ID;
    const row = panel.getByTestId(`command-center-chat-row-${serverId}:${seed.archivedId}`);
    if (process.env.CHAT_SEARCH_BEFORE === "1") {
      // The app before chat search: nothing matches a word only an archived chat contains.
      await expect(panel.getByText("No matches")).toBeVisible();
      await shot(page, "before-search.png");
      return;
    }
    await expect(row).toBeVisible({ timeout: 15_000 });
    await expect(row).toContainText("Zoo trip planning");
    await expect(row).toContainText(`Tweety Bird · We picked the ${ARCHIVED_ONLY_WORD} enclosure`);
    await expect(row.getByTestId("command-center-chat-archived")).toHaveText("Archived");
    await expect(panel.getByText("Chats", { exact: true })).toBeVisible();
    await shot(page, "after-search.png");

    await row.click();
    // Opened in its workspace, pinned like a notification tap, with the usual archived callout.
    await expect(page).toHaveURL(/\/workspace\//);
    // The compact layout has no tab strip to name the chat in.
    if (!PHONE) {
      await expect(page.getByText("Zoo trip planning").first()).toBeVisible({ timeout: 30_000 });
    }
    await expect(page.getByText("This agent is archived").first()).toBeVisible({ timeout: 30_000 });
    await shot(page, "after-opened.png");
  });
});
