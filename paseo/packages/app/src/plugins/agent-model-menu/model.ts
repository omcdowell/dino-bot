import type {
  PluginAgentModelMenuAgent,
  PluginAgentModelMenuContribution,
} from "@getpaseo/plugin/client";
import type { InstalledPlugin } from "../types";

export interface AgentModelMenuMatch {
  plugin: InstalledPlugin;
  menu: PluginAgentModelMenuContribution;
}

/** The first plugin model menu on this host that claims the agent; a throwing `matches` claims nothing. */
export function findAgentModelMenu(
  plugins: readonly InstalledPlugin[],
  serverId: string,
  agent: Pick<PluginAgentModelMenuAgent, "provider" | "labels">,
): AgentModelMenuMatch | null {
  for (const plugin of plugins) {
    if (plugin.serverId !== serverId) continue;
    for (const menu of plugin.agentModelMenus) {
      try {
        if (menu.matches(agent)) return { plugin, menu };
      } catch (error) {
        console.warn(`[Plugins] Agent model menu ${plugin.id}/${menu.id} matches() failed`, error);
      }
    }
  }
  return null;
}
