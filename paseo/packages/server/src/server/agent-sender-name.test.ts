import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { resolveAgentSenderName } from "./agent-sender-name.js";

describe("resolveAgentSenderName", () => {
  let root: string;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "paseo-sender-name-"));
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  async function botFolder(id: string, meta?: unknown): Promise<string> {
    const dir = join(root, id);
    await mkdir(dir, { recursive: true });
    if (meta !== undefined) {
      await writeFile(
        join(dir, ".bot.json"),
        typeof meta === "string" ? meta : JSON.stringify(meta),
      );
    }
    return dir;
  }

  it("names a bot chat with the bot list's name from .bot.json", async () => {
    const cwd = await botFolder("atlas", { name: "Atlas" });

    await expect(
      resolveAgentSenderName({
        agent: { cwd, provider: "optchat-cc", labels: { bot: "atlas" } },
        storedTitle: "Atlas",
      }),
    ).resolves.toBe("Atlas");
  });

  it("follows a rename at once: .bot.json wins over the chat's older title", async () => {
    const cwd = await botFolder("bitzer", { name: "Bitzer the Dog" });

    await expect(
      resolveAgentSenderName({
        agent: {
          cwd,
          provider: "optchat-cc",
          labels: { bot: "bitzer" },
          config: { title: "Bitzer" },
        },
        storedTitle: "Bitzer",
      }),
    ).resolves.toBe("Bitzer the Dog");
  });

  it("names an unlabelled OptChat chat in a bot folder after its bot", async () => {
    const cwd = await botFolder("juniper", { name: "Juniper" });

    await expect(
      resolveAgentSenderName({ agent: { cwd, provider: "optchat/anthropic/claude-opus-5-5" } }),
    ).resolves.toBe("Juniper");
  });

  it("falls back to the chat title, then the title-cased bot id, without a usable .bot.json", async () => {
    const titled = await botFolder("pebble", "{not json");
    const bare = await botFolder("tweety-bird");

    await expect(
      resolveAgentSenderName({
        agent: { cwd: titled, provider: "optchat-cc", labels: { bot: "pebble" } },
        storedTitle: "Pebble",
      }),
    ).resolves.toBe("Pebble");
    await expect(
      resolveAgentSenderName({
        agent: { cwd: bare, provider: "optchat-cc", labels: { bot: "tweety-bird" } },
      }),
    ).resolves.toBe("Tweety Bird");
  });

  it("names a group chat member with the bot and the group", async () => {
    const cwd = await botFolder("rooms-alarm-clock", { name: "Not this" });

    await expect(
      resolveAgentSenderName({
        agent: {
          cwd,
          provider: "optchat-cc",
          labels: { room: "alarm-clock", "room-member": "bitzer" },
        },
        storedTitle: "Bitzer · Alarm Clock",
      }),
    ).resolves.toBe("Bitzer · Alarm Clock");
    await expect(
      resolveAgentSenderName({
        agent: {
          cwd,
          provider: "optchat-cc",
          labels: { room: "alarm-clock", "room-member": "bitzer" },
        },
      }),
    ).resolves.toBe("Bitzer · Alarm Clock");
  });

  it("names a worker or plain agent with its own title, the stored one first", async () => {
    const cwd = await botFolder("project", { name: "Ignored: not a bot chat" });

    await expect(
      resolveAgentSenderName({
        agent: { cwd, provider: "pi", labels: {}, config: { title: "fix-login-worker" } },
      }),
    ).resolves.toBe("fix-login-worker");
    await expect(
      resolveAgentSenderName({
        agent: { cwd, provider: "pi", config: { title: "first title" } },
        storedTitle: "  Release   notes ",
      }),
    ).resolves.toBe("Release notes");
  });

  it("returns null for an agent nothing names, so the generic title stays", async () => {
    const cwd = await botFolder("plain");

    await expect(
      resolveAgentSenderName({
        agent: { cwd, provider: "pi", config: { title: "  " } },
        storedTitle: null,
      }),
    ).resolves.toBeNull();
    await expect(
      resolveAgentSenderName({ agent: { cwd: join(root, "missing"), provider: "optchat-cc" } }),
    ).resolves.toBeNull();
  });
});
