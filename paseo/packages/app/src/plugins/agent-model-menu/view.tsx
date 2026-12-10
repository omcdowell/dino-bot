import { PluginClientStateProvider } from "@getpaseo/plugin/client/host";
import type { PluginAgentModelMenuAgent, PluginAgentModelMenuProps } from "@getpaseo/plugin/client";
import type { PluginTheme } from "@getpaseo/plugin";
import React, { type ComponentType, useMemo } from "react";
import { withUnistyles } from "react-native-unistyles";
import { useIsCompactFormFactor } from "@/constants/layout";
import { useHosts } from "@/runtime/host-runtime";
import type { Theme } from "@/styles/theme";
import { createPluginClientStateSource } from "../client-state/source";
import { useInstalledPlugins } from "../registry";
import { PluginInstallationProvider } from "../installation-provider";
import { SurfaceErrorBoundary } from "../surface-error-boundary";
import { toPluginTheme } from "../theme";
import { resolvePluginPlatform } from "../platform";
import { findAgentModelMenu, type AgentModelMenuMatch } from "./model";

export type { AgentModelMenuMatch } from "./model";

const pluginThemeMapping = (theme: Theme) => ({ theme: toPluginTheme(theme) });

export function useAgentModelMenu(
  serverId: string,
  agent: Pick<PluginAgentModelMenuAgent, "provider" | "labels"> | null,
): AgentModelMenuMatch | null {
  const plugins = useInstalledPlugins();
  const provider = agent?.provider;
  const labels = agent?.labels;
  return useMemo(
    () => (provider && labels ? findAgentModelMenu(plugins, serverId, { provider, labels }) : null),
    [labels, plugins, provider, serverId],
  );
}

function AgentModelMenuBody({
  match,
  serverId,
  agentId,
  agent,
  disabled,
  theme,
}: {
  match: AgentModelMenuMatch;
  serverId: string;
  agentId: string;
  agent: PluginAgentModelMenuAgent;
  disabled: boolean;
  theme: PluginTheme;
}) {
  const compact = useIsCompactFormFactor();
  const hosts = useHosts();
  const hostLabel = hosts.find((host) => host.serverId === serverId)?.label ?? serverId;
  const host = useMemo(() => ({ id: serverId, label: hostLabel }), [hostLabel, serverId]);
  const layout = useMemo(() => ({ compact, platform: resolvePluginPlatform() }), [compact]);
  const stateSource = useMemo(() => createPluginClientStateSource(serverId), [serverId]);
  const Component = match.menu.Component as ComponentType<PluginAgentModelMenuProps>;
  return (
    <SurfaceErrorBoundary installation={match.plugin} resetKey={agentId} Surface={Component}>
      <PluginInstallationProvider plugin={match.plugin}>
        <PluginClientStateProvider source={stateSource}>
          <Component
            agentId={agentId}
            agent={agent}
            disabled={disabled}
            theme={theme}
            host={host}
            layout={layout}
          />
        </PluginClientStateProvider>
      </PluginInstallationProvider>
    </SurfaceErrorBoundary>
  );
}

const ThemedAgentModelMenuBody = withUnistyles(AgentModelMenuBody);

/** A plugin's model menu for one agent, in place of the composer's model and thinking controls. */
export function PluginAgentModelMenuView({
  match,
  serverId,
  agentId,
  provider,
  model,
  thinkingOptionId,
  labels,
  disabled,
}: {
  match: AgentModelMenuMatch;
  serverId: string;
  agentId: string;
  provider: string;
  model: string | null | undefined;
  thinkingOptionId: string | null | undefined;
  labels: Record<string, string>;
  disabled: boolean;
}) {
  const agent = useMemo<PluginAgentModelMenuAgent>(
    () => ({ provider, model: model ?? null, thinkingOptionId: thinkingOptionId ?? null, labels }),
    [labels, model, provider, thinkingOptionId],
  );
  return (
    <ThemedAgentModelMenuBody
      match={match}
      serverId={serverId}
      agentId={agentId}
      agent={agent}
      disabled={disabled}
      uniProps={pluginThemeMapping}
    />
  );
}
