import { QueryClient } from "@tanstack/react-query";
import { describe, expect, it, vi } from "vitest";
import type { InstalledPlugin } from "../types";
import { findAgentModelMenu } from "./model";

function Menu() {
  return null;
}

function plugin(
  id: string,
  serverId: string,
  menus: InstalledPlugin["agentModelMenus"],
): InstalledPlugin {
  return {
    id,
    serverId,
    clientBundle: "bundle",
    lifetime: new AbortController(),
    queryClient: new QueryClient(),
    paseo: {} as InstalledPlugin["paseo"],
    invoke: async () => undefined,
    cleanup: () => {},
    settingsScreens: [],
    surfaces: [],
    sidebarItems: { header: [], footer: [] },
    legacySidebarItems: [],
    workspacePanels: [],
    commandCenterItems: [],
    clientSlashCommands: [],
    attachmentSources: [],
    themes: [],
    timelineTransformers: [],
    timelineRenderers: [],
    agentModelMenus: menus,
  };
}

const labelled = {
  id: "bot-chat",
  matches: (agent: { provider: string; labels: Record<string, string> }) => !!agent.labels.bot,
  Component: Menu,
};

describe("findAgentModelMenu", () => {
  it("returns the first menu on the agent's host that claims the agent", () => {
    const other = plugin("bots", "host-2", [labelled]);
    const mine = plugin("bots", "host-1", [labelled]);
    const match = findAgentModelMenu([other, mine], "host-1", {
      provider: "optchat-cc",
      labels: { bot: "kit" },
    });
    expect(match?.plugin).toBe(mine);
    expect(match?.menu.id).toBe("bot-chat");
  });

  it("leaves agents no menu claims to the app's own controls", () => {
    const plugins = [plugin("bots", "host-1", [labelled])];
    expect(findAgentModelMenu(plugins, "host-1", { provider: "claude", labels: {} })).toBeNull();
    expect(
      findAgentModelMenu(plugins, "host-2", { provider: "optchat", labels: { bot: "kit" } }),
    ).toBeNull();
  });

  it("skips a menu whose matches() throws", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const broken = {
      id: "broken",
      matches: () => {
        throw new Error("boom");
      },
      Component: Menu,
    };
    const plugins = [plugin("a", "host-1", [broken]), plugin("bots", "host-1", [labelled])];
    const match = findAgentModelMenu(plugins, "host-1", {
      provider: "optchat",
      labels: { bot: "kit" },
    });
    expect(match?.plugin.id).toBe("bots");
    expect(warn).toHaveBeenCalledOnce();
    warn.mockRestore();
  });
});
