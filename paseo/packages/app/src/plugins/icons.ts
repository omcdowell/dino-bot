import { createElement, type ReactElement } from "react";
import type { PluginIconProps } from "@getpaseo/plugin/client";
import type { LucideIcon } from "lucide-react-native";
import { isLucideIconName, lucideIconByName } from "@/on-demand/lucide";

// Plugins name any Lucide icon. The drawings load on demand (src/on-demand/lucide.tsx), so a name is
// checked for shape here and for existence when it first draws (an unknown name draws nothing).
export function resolvePluginIcon(name: string): LucideIcon {
  if (!isLucideIconName(name)) throw new Error(`Unknown Lucide icon: ${name}`);
  return lucideIconByName(name);
}

export function Icon({ name, size, color }: PluginIconProps): ReactElement | null {
  return isLucideIconName(name) ? createElement(lucideIconByName(name), { size, color }) : null;
}
