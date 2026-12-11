import { Redirect, type Href } from "expo-router";
import { useEffect, useState } from "react";
import { useHostRouteServerId } from "@/navigation/host-route-context";
import {
  resolveHostIndexRoute,
  resolveWorkspaceSelectionStatus,
} from "@/navigation/host-runtime-bootstrap";
import { StartupSplashScreen } from "@/screens/startup-splash-screen";
import { useMobileHomeStartRoute, useStartHome } from "@/plugins/mobile-home-runtime";
import type { MobileHome } from "@/plugins/mobile-home";
import { isMobileHomeMounted, popToMobileHome } from "@/navigation/workspace-route-navigation";
import { useHasHydratedWorkspaces, useWorkspaceExists } from "@/stores/session-store-hooks";
import {
  useIsLastWorkspaceSelectionHydrated,
  useLastWorkspaceSelection,
} from "@/stores/navigation-active-workspace-store";

export default function HostIndexRoute() {
  const serverId = useHostRouteServerId();
  const workspaceSelection = useLastWorkspaceSelection();
  const isWorkspaceSelectionLoaded = useIsLastWorkspaceSelectionHydrated();
  const workspaceSelectionWorkspaceId =
    workspaceSelection?.serverId === serverId ? workspaceSelection.workspaceId : null;
  const hasHydratedWorkspaces = useHasHydratedWorkspaces(serverId);
  const workspaceSelectionExists = useWorkspaceExists(serverId, workspaceSelectionWorkspaceId);

  const mobileHome = useStartHome();
  const mobileHomeStart = useMobileHomeStartRoute();

  if (!serverId || !isWorkspaceSelectionLoaded || !mobileHomeStart.ready) {
    return <StartupSplashScreen />;
  }

  const href = resolveHostIndexRoute({
    serverId,
    workspaceSelection,
    workspaceSelectionStatus: resolveWorkspaceSelectionStatus({
      hasHydratedWorkspaces,
      workspaceExists: workspaceSelectionExists,
    }),
    mobileHome:
      mobileHome && mobileHomeStart.route
        ? { serverId: mobileHome.serverId, route: mobileHomeStart.route }
        : null,
  });
  if (mobileHome && href === mobileHomeStart.route) {
    return <RedirectToMobileHome home={mobileHome} href={href} />;
  }
  return <Redirect href={href} />;
}

/**
 * The host index opened over a home that is still mounted (a notification or link to the host,
 * an archived workspace's redirect): go back to that home. Replacing the index with the home
 * route would leave a second home mounted, and everything the home opens would open twice.
 */
function RedirectToMobileHome({ home, href }: { home: MobileHome; href: Href }) {
  const [mounted] = useState(() => isMobileHomeMounted(home));
  useEffect(() => {
    if (mounted) popToMobileHome(home);
  }, [home, mounted]);
  return mounted ? <StartupSplashScreen /> : <Redirect href={href} />;
}
