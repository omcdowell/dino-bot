import { useRouter, type Href } from "expo-router";
import ChevronRight from "lucide-react-native/icons/chevron-right";
import WifiOff from "lucide-react-native/icons/wifi-off";
import { memo, useCallback } from "react";
import { useTranslation } from "react-i18next";
import { Pressable, Text, View } from "react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { useIsCompactFormFactor } from "@/constants/layout";
import type { ConnectionFaultView } from "@/hooks/use-connection-fault";
import type { Theme } from "@/styles/theme";
import { buildNetworkRoute } from "@/utils/host-routes";
import { openExplorerSidebarView } from "@/workspace-tabs/explorer-sidebar";
import { buildWorkspaceTabPersistenceKey } from "@/workspace-tabs/model";

const ThemedWifiOff = withUnistyles(WifiOff);
const ThemedChevronRight = withUnistyles(ChevronRight);
const warningIcon = (theme: Theme) => ({ color: theme.colors.statusWarning });
const mutedIcon = (theme: Theme) => ({ color: theme.colors.foregroundMuted });

/** The daemon link's reasons while the host is not connected: the app keeps reconnecting. */
const HOST_RECONNECTING_REASONS = new Set([
  "daemonReconnecting",
  "daemonOffline",
  "daemonOfflineWithError",
]);
/** Reasons whose Network page text carries a raw error; the banner says them without it. */
const BANNER_REASONS = new Set(["magicDnsFailing", "providerUnreachable"]);

/**
 * The banner's words: plain, never a raw OS or provider error (those stay on the Network page the
 * chevron opens). Every outage of the host reads the same while the app reconnects, so the banner
 * does not change wording with each attempt (connecting, socket error, offline).
 */
export function describeConnectionFault(
  t: (key: string, params?: Record<string, unknown>) => string,
  fault: ConnectionFaultView,
): { text: string; waiting: string | null } {
  const host = fault.params?.host;
  const waiting = fault.waiting > 0 ? t("network.banner.waiting", { count: fault.waiting }) : null;
  if (fault.link === "daemon" && host && HOST_RECONNECTING_REASONS.has(fault.reason)) {
    return { text: t("network.banner.hostReconnecting", { host }), waiting };
  }
  const { error: _rawError, ...params } = fault.params ?? {};
  const reason = BANNER_REASONS.has(fault.reason)
    ? t(`network.banner.reasons.${fault.reason}`, params)
    : t(`network.reasons.${fault.reason}`, params);
  const text = fault.link === "phone" || !host ? reason : `${host}: ${reason}`;
  return { text, waiting };
}

/**
 * Says which link is down (lowest failing first) and how many messages are waiting. Tapping it
 * opens the Network page: the Explorer tab where there is an Explorer, else the full-screen route.
 * `fault` is the panel's one connection state (useConnectionFault, read once by the panel): the
 * panel's "Reconnecting to host" toast reads the same value and stays hidden while this shows.
 * One line: a long host name ends in an ellipsis, the waiting count stays whole.
 */
export const ConnectionBanner = memo(function ConnectionBanner({
  serverId,
  fault,
  workspaceId,
  cwd,
}: {
  serverId: string;
  fault: ConnectionFaultView | null;
  workspaceId?: string | null;
  cwd?: string | null;
}) {
  const { t } = useTranslation();
  const router = useRouter();
  const isCompact = useIsCompactFormFactor();
  const handlePress = useCallback(() => {
    if (workspaceId && cwd) {
      openExplorerSidebarView({
        isCompact,
        workspaceKey: buildWorkspaceTabPersistenceKey({ serverId, workspaceId }),
        checkout: { serverId, cwd, isGit: true },
        view: "network",
      });
      return;
    }
    router.push(buildNetworkRoute(serverId) as Href);
  }, [cwd, isCompact, router, serverId, workspaceId]);
  if (!fault) return null;
  const { text, waiting } = describeConnectionFault(t, fault);
  const spoken = waiting ? `${text} · ${waiting}` : text;
  return (
    <Pressable
      onPress={handlePress}
      style={styles.banner}
      accessibilityRole="button"
      accessibilityLabel={`${spoken}. ${t("network.banner.open")}`}
      testID="connection-banner"
    >
      <ThemedWifiOff size={14} uniProps={warningIcon} />
      <View style={styles.textWrap}>
        <Text
          style={styles.text}
          numberOfLines={1}
          ellipsizeMode="tail"
          testID="connection-banner-text-one-line"
        >
          {text}
        </Text>
        {waiting ? (
          <Text style={[styles.text, styles.waiting]} numberOfLines={1}>
            {` · ${waiting}`}
          </Text>
        ) : null}
      </View>
      <ThemedChevronRight size={14} uniProps={mutedIcon} />
    </Pressable>
  );
});

const styles = StyleSheet.create((theme) => ({
  banner: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
    paddingHorizontal: theme.spacing[3],
    paddingVertical: theme.spacing[2],
    backgroundColor: theme.colors.statusWarningTint,
    borderBottomWidth: 1,
    borderBottomColor: theme.colors.border,
  },
  textWrap: {
    flex: 1,
    minWidth: 0,
    flexDirection: "row",
    alignItems: "center",
  },
  text: {
    flexShrink: 1,
    color: theme.colors.foreground,
    fontSize: theme.fontSize.sm,
  },
  waiting: {
    flexShrink: 0,
  },
}));
