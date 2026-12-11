import { useCallback, useMemo, useRef, useState } from "react";
import { CODE_SURFACE_DATASET } from "@/styles/code-surface";
import { useTranslation } from "react-i18next";
import { Text, View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { useShallow } from "zustand/shallow";
import type { SudoRequest } from "@getpaseo/protocol/messages";
import {
  AdaptiveModalSheet,
  AdaptiveTextInput,
  type SheetHeader,
} from "@/components/adaptive-modal-sheet";
import { Button } from "@/components/ui/button";
import { getHostRuntimeStore } from "@/runtime/host-runtime";
import { formatSudoCommand } from "./sudo-command-text";
import { selectNextSudoRequest, useSudoRequestsStore } from "./sudo-requests-store";

const FLEX_ONE_STYLE = { flex: 1 };

/**
 * "Sudo request": one open request at a time, oldest first, from any host. Approve sends the typed
 * password over the host's connection (encrypted: the daemon refuses an approve otherwise) and
 * forgets it at once; nothing here stores or logs it.
 */
export function SudoRequestSheet() {
  const pending = useSudoRequestsStore(useShallow(selectNextSudoRequest));
  const later = useSudoRequestsStore((state) => state.later);
  const pendingId = pending?.request.id;
  const onLater = useCallback(() => {
    if (pendingId) later(pendingId);
  }, [later, pendingId]);
  if (!pending) return null;
  return (
    <SudoRequestCard
      key={pending.request.id}
      serverId={pending.serverId}
      request={pending.request}
      othersWaiting={pending.othersWaiting}
      onLater={onLater}
    />
  );
}

type AnswerError = "not_found" | "not_allowed" | "insecure_channel" | "password_required";

function SudoRequestCard({
  serverId,
  request,
  othersWaiting,
  onLater,
}: {
  serverId: string;
  request: SudoRequest;
  othersWaiting: number;
  onLater: () => void;
}) {
  const { t } = useTranslation();
  const passwordRef = useRef("");
  const [passwordResetKey, setPasswordResetKey] = useState(0);
  const [busy, setBusy] = useState<"approve" | "deny" | null>(null);
  const [error, setError] = useState<string | null>(null);

  const header = useMemo<SheetHeader>(
    () => ({
      title: t("sudo.title"),
      subtitle: othersWaiting > 0 ? t("sudo.more", { count: othersWaiting }) : undefined,
    }),
    [othersWaiting, t],
  );

  const describeError = useCallback(
    (code: AnswerError | null) => (code ? t(`sudo.errors.${code}`) : null),
    [t],
  );

  const answer = useCallback(
    async (decision: "approve" | "deny") => {
      const client = getHostRuntimeStore().getSnapshot(serverId)?.client ?? null;
      const password = decision === "approve" ? passwordRef.current : undefined;
      // Forget the typed password now, whatever happens next.
      passwordRef.current = "";
      setPasswordResetKey((key) => key + 1);
      if (decision === "approve" && !password) {
        setError(describeError("password_required"));
        return;
      }
      if (!client) {
        setError(t("sudo.errors.failed", { message: "not connected" }));
        return;
      }
      setBusy(decision);
      setError(null);
      try {
        const result = await client.sudoAnswer({
          sudoRequestId: request.id,
          decision,
          ...(password ? { password } : {}),
        });
        // On success the request leaves the host's list and this card unmounts.
        if (!result.ok) setError(describeError(result.error));
      } catch (caught) {
        setError(
          t("sudo.errors.failed", {
            message: caught instanceof Error ? caught.message : String(caught),
          }),
        );
      } finally {
        setBusy(null);
      }
    },
    [describeError, request.id, serverId, t],
  );

  const handlePasswordChange = useCallback((value: string) => {
    passwordRef.current = value;
  }, []);
  const handleApprove = useCallback(() => void answer("approve"), [answer]);
  const handleDeny = useCallback(() => void answer("deny"), [answer]);

  const expiresAt = new Date(request.expiresAt).toLocaleTimeString([], {
    hour: "2-digit",
    minute: "2-digit",
  });

  return (
    <AdaptiveModalSheet
      visible
      header={header}
      onClose={onLater}
      desktopMaxWidth={560}
      testID="sudo-request-sheet"
    >
      <View style={styles.body}>
        <Row label={t("sudo.from")} value={request.requester} testID="sudo-request-requester" />
        <View style={styles.row}>
          <Text style={styles.label}>{t("sudo.command")}</Text>
          <Text
            selectable
            style={styles.command}
            dataSet={CODE_SURFACE_DATASET}
            testID="sudo-request-command"
          >
            {formatSudoCommand(request.argv)}
          </Text>
        </View>
        <Row label={t("sudo.runAs")} value={request.runAs ?? t("sudo.root")} />
        {request.preserveEnv ? (
          <Text style={styles.warning}>{t("sudo.keepsEnvironment")}</Text>
        ) : null}
        <Row label={t("sudo.directory")} value={request.cwd} mono />
        <Row label={t("sudo.host")} value={request.host} />
        <Row label={t("sudo.reason")} value={request.reason ?? t("sudo.noReason")} />
        {request.attempt > 1 ? (
          <Text style={styles.warning}>{t("sudo.attempt", { attempt: request.attempt })}</Text>
        ) : null}
        <Text style={styles.hint}>{t("sudo.expires", { time: expiresAt })}</Text>

        <View style={styles.row}>
          <Text style={styles.label}>{t("sudo.password", { host: request.host })}</Text>
          <AdaptiveTextInput
            testID="sudo-request-password"
            resetKey={`sudo-password-${passwordResetKey}`}
            accessibilityLabel={t("sudo.passwordPlaceholder")}
            placeholder={t("sudo.passwordPlaceholder")}
            onChangeText={handlePasswordChange}
            onSubmitEditing={handleApprove}
            secureTextEntry
            autoCapitalize="none"
            autoCorrect={false}
            autoComplete="off"
            editable={busy === null}
            style={styles.input}
          />
        </View>
        {error ? <Text style={styles.error}>{error}</Text> : null}

        <View style={styles.actions}>
          <Button
            style={FLEX_ONE_STYLE}
            variant="secondary"
            onPress={handleDeny}
            loading={busy === "deny"}
            disabled={busy !== null}
            testID="sudo-request-deny"
          >
            {t("sudo.deny")}
          </Button>
          <Button
            style={FLEX_ONE_STYLE}
            variant="default"
            onPress={handleApprove}
            loading={busy === "approve"}
            disabled={busy !== null}
            testID="sudo-request-approve"
          >
            {t("sudo.approve")}
          </Button>
        </View>
      </View>
    </AdaptiveModalSheet>
  );
}

function Row({
  label,
  value,
  mono = false,
  testID,
}: {
  label: string;
  value: string;
  mono?: boolean;
  testID?: string;
}) {
  return (
    <View style={styles.row}>
      <Text style={styles.label}>{label}</Text>
      <Text
        selectable
        style={mono ? styles.mono : styles.value}
        dataSet={mono ? CODE_SURFACE_DATASET : undefined}
        testID={testID}
      >
        {value}
      </Text>
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  body: {
    gap: theme.spacing[3],
  },
  row: {
    gap: theme.spacing[1],
  },
  label: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
    fontWeight: theme.fontWeight.medium,
  },
  value: {
    color: theme.colors.foreground,
    fontSize: theme.fontSize.base,
  },
  mono: {
    color: theme.colors.foreground,
    fontSize: theme.fontSize.sm,
    fontFamily: theme.fontFamily.mono,
  },
  command: {
    color: theme.colors.foreground,
    fontSize: theme.fontSize.sm,
    fontFamily: theme.fontFamily.mono,
    backgroundColor: theme.colors.surface2,
    borderRadius: theme.borderRadius.md,
    padding: theme.spacing[3],
  },
  warning: {
    color: theme.colors.destructive,
    fontSize: theme.fontSize.sm,
  },
  hint: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
  },
  input: {
    backgroundColor: theme.colors.surface2,
    borderRadius: theme.borderRadius.lg,
    paddingHorizontal: theme.spacing[4],
    paddingVertical: theme.spacing[3],
    color: theme.colors.foreground,
    borderWidth: 1,
    borderColor: theme.colors.border,
  },
  error: {
    color: theme.colors.destructive,
    fontSize: theme.fontSize.base,
  },
  actions: {
    flexDirection: "row",
    gap: theme.spacing[3],
    marginTop: theme.spacing[2],
  },
}));
