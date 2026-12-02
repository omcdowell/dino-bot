import { createContext, useContext } from "react";

/**
 * The plugin a surface belongs to, for app hooks a plugin calls that must name it later without
 * the screen (the outbox sends after the screen is gone, and after an app restart).
 */
export const PluginInstallationIdContext = createContext<string | null>(null);

export function usePluginInstallationId(): string {
  const id = useContext(PluginInstallationIdContext);
  if (!id) throw new Error("This hook must run inside a contributed plugin surface");
  return id;
}
