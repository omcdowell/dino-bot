import { useCallback, useMemo } from "react";
import { useTranslation } from "react-i18next";
import { Pressable, Text, View } from "react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import QrCode from "lucide-react-native/icons/qr-code";
import Link2 from "lucide-react-native/icons/link-2";
import ClipboardPaste from "lucide-react-native/icons/clipboard-paste";
import { AdaptiveModalSheet, type SheetHeader } from "./adaptive-modal-sheet";
import { isFdroidBuild } from "@/constants/build-profile";
import { isNative } from "@/constants/platform";
import { RELEASE_POLICY } from "@/constants/flavour";
import type { Theme } from "@/styles/theme";
import { useOtaReloadHold } from "@/ota/reload-guards";

/** Relay pairing off (public flavour): the pasted link is a direct Tailscale offer, not a relay. */
const PASTE_LINK_TAILNET_DESCRIPTION = "From your computer's setup. Connects through Tailscale.";

const ThemedQrCode = withUnistyles(QrCode);
const ThemedLink2 = withUnistyles(Link2);
const ThemedClipboardPaste = withUnistyles(ClipboardPaste);
const foregroundIconMapping = (theme: Theme) => ({ color: theme.colors.foreground });

const styles = StyleSheet.create((theme) => ({
  option: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[4],
    padding: theme.spacing[4],
    borderRadius: theme.borderRadius.xl,
    backgroundColor: theme.colors.surface2,
    borderWidth: 1,
    borderColor: theme.colors.border,
  },
  optionText: {
    color: theme.colors.foreground,
    fontSize: theme.fontSize.base,
    fontWeight: theme.fontWeight.normal,
  },
  optionSubtext: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.base,
    marginTop: theme.spacing[1],
  },
  optionBody: {
    flex: 1,
  },
}));

export interface AddHostMethodModalProps {
  visible: boolean;
  onClose: () => void;
  onDirectConnection: () => void;
  onScanQr: () => void;
  onPasteLink: () => void;
}

export function AddHostMethodModal({
  visible,
  onClose,
  onDirectConnection,
  onScanQr,
  onPasteLink,
}: AddHostMethodModalProps) {
  useOtaReloadHold("pairing", visible);
  const { t } = useTranslation();
  const header = useMemo<SheetHeader>(() => ({ title: t("pairing.connectionMethods.title") }), [t]);

  const handleDirect = useCallback(() => {
    onDirectConnection();
  }, [onDirectConnection]);

  const handleScan = useCallback(() => {
    onScanQr();
  }, [onScanQr]);

  const handlePaste = useCallback(() => {
    onPasteLink();
  }, [onPasteLink]);

  return (
    <AdaptiveModalSheet
      header={header}
      visible={visible}
      onClose={onClose}
      testID="add-host-method-modal"
    >
      {/* Public flavour: Tailscale only, so no manual host:port entry (as on the welcome screen). */}
      {RELEASE_POLICY.tailnetOnly ? null : (
        <Pressable
          style={styles.option}
          onPress={handleDirect}
          accessibilityRole="button"
          accessibilityLabel={t("pairing.connectionMethods.direct.title")}
          testID="add-host-method-direct"
        >
          <ThemedLink2 size={18} uniProps={foregroundIconMapping} />
          <View style={styles.optionBody}>
            <Text style={styles.optionText}>{t("pairing.connectionMethods.direct.title")}</Text>
            <Text style={styles.optionSubtext}>
              {t("pairing.connectionMethods.direct.description")}
            </Text>
          </View>
        </Pressable>
      )}

      {isNative && !isFdroidBuild ? (
        <Pressable
          style={styles.option}
          onPress={handleScan}
          accessibilityRole="button"
          accessibilityLabel={t("pairing.connectionMethods.scanQr.title")}
        >
          <ThemedQrCode size={18} uniProps={foregroundIconMapping} />
          <View style={styles.optionBody}>
            <Text style={styles.optionText}>{t("pairing.connectionMethods.scanQr.title")}</Text>
            <Text style={styles.optionSubtext}>
              {t("pairing.connectionMethods.scanQr.description")}
            </Text>
          </View>
        </Pressable>
      ) : null}

      <Pressable
        style={styles.option}
        onPress={handlePaste}
        accessibilityRole="button"
        accessibilityLabel={t("pairing.connectionMethods.pasteLink.title")}
        testID="add-host-method-pair-link"
      >
        <ThemedClipboardPaste size={18} uniProps={foregroundIconMapping} />
        <View style={styles.optionBody}>
          <Text style={styles.optionText}>{t("pairing.connectionMethods.pasteLink.title")}</Text>
          <Text style={styles.optionSubtext}>
            {RELEASE_POLICY.relayPairing
              ? t("pairing.connectionMethods.pasteLink.description")
              : PASTE_LINK_TAILNET_DESCRIPTION}
          </Text>
        </View>
      </Pressable>
    </AdaptiveModalSheet>
  );
}
