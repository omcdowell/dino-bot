import { useCallback, useState } from "react";
import { StyleSheet, Text, View } from "react-native";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useFetchQuery } from "@/data/query";
import { Button } from "@/components/ui/button";
import { SettingsSection } from "@/components/settings/headings/settings-section";
import { FormTextInput } from "@/components/ui/form-field";
import { resolveFilePreviewReadTarget } from "@/file-explorer/preview-target";
import { useHostRuntimeClient, useHostRuntimeIsConnected } from "@/runtime/host-runtime";
import { useDownloadStore } from "@/stores/download-store";
import { settingsStyles } from "@/styles/settings";
import {
  DATA_RPC,
  canErase,
  formatBytes,
  parseDataSummary,
  parseExportFile,
  summaryLine,
  type DataExportFile,
  type DataSummary,
} from "./data-card-model";

const DATA_SCOPE = "data-export";

/**
 * Host > Your data: export everything or one bot (a .tar.gz the phone saves or shares), and erase one
 * bot after typing its name. Hidden when the host's bots plugin does not answer data.summary.
 * Erasing everything (`--all`) or one chat stays on the computer: `dinobot data delete`.
 */
export function DataCard({ serverId }: { serverId: string }) {
  const client = useHostRuntimeClient(serverId);
  const isConnected = useHostRuntimeIsConnected(serverId);
  const queryClient = useQueryClient();
  const startDownload = useDownloadStore((state) => state.startDownload);
  const queryKey = ["data-summary", serverId];
  const [bot, setBot] = useState<string | null>(null);
  const [typed, setTyped] = useState("");
  const [notice, setNotice] = useState<string | null>(null);

  const query = useFetchQuery({
    queryKey,
    dataShape: "value",
    staleTimeMs: 30_000,
    enabled: isConnected && client !== null,
    retry: false,
    queryFn: async (): Promise<DataSummary | null> => {
      if (!client) return null;
      try {
        return parseDataSummary(
          await client.invokePluginRpc(DATA_RPC.pluginId, DATA_RPC.summary, {}),
        );
      } catch {
        return null;
      }
    },
  });

  const download = useCallback(
    (file: DataExportFile) => {
      if (!client) return;
      void startDownload({
        serverId,
        scopeId: DATA_SCOPE,
        fileName: file.name,
        path: file.file,
        daemonProfile: undefined,
        requestFileDownloadToken: async () => ({
          token: null,
          fileName: null,
          mimeType: null,
          error: "Exports are read over the host connection.",
        }),
        readFileOverSocket: async (path, onProgress) => {
          const target = resolveFilePreviewReadTarget({ path });
          if (!target) throw new Error("Export unavailable.");
          const read = await client.readFile(target.cwd, target.path, undefined, undefined, {
            onProgress,
          });
          return { bytes: read.bytes, mime: "application/gzip" };
        },
      });
    },
    [client, serverId, startDownload],
  );

  const exportMutation = useMutation({
    mutationFn: async (scope: string | null) => {
      if (!client) throw new Error("Not connected to this host.");
      const file = parseExportFile(
        await client.invokePluginRpc(DATA_RPC.pluginId, DATA_RPC.export, { bot: scope }),
      );
      if (!file) throw new Error("The host did not make an export.");
      return file;
    },
    onSuccess: (file) => {
      setNotice(`Exported ${file.name} (${formatBytes(file.bytes)}).`);
      download(file);
      void queryClient.invalidateQueries({ queryKey });
    },
  });

  const deleteMutation = useMutation({
    mutationFn: async (name: string) => {
      if (!client) throw new Error("Not connected to this host.");
      const answer = (await client.invokePluginRpc(DATA_RPC.pluginId, DATA_RPC.delete, {
        bot: name,
        confirmName: name,
      })) as { chats?: number; bytes?: number } | null;
      return { name, chats: answer?.chats ?? 0, bytes: answer?.bytes ?? 0 };
    },
    onSuccess: (r) => {
      setNotice(`Erased ${r.name}: ${r.chats} chats, ${formatBytes(r.bytes)}.`);
      setBot(null);
      setTyped("");
      void queryClient.invalidateQueries({ queryKey });
    },
  });

  const handleExport = useCallback(() => exportMutation.mutate(bot), [exportMutation, bot]);
  const handleErase = useCallback(() => {
    if (bot) deleteMutation.mutate(bot);
  }, [deleteMutation, bot]);
  const handleChoose = useCallback((name: string) => {
    setBot((current) => (current === name ? null : name));
    setTyped("");
  }, []);

  const summary = query.data ?? null;
  if (!isConnected || !summary) return null;
  const busy = exportMutation.isPending || deleteMutation.isPending;
  const error = exportMutation.error ?? deleteMutation.error;

  return (
    <SettingsSection title="Your data">
      <View style={settingsStyles.card} testID="host-page-data-card">
        <View style={settingsStyles.row}>
          <View style={settingsStyles.rowContent}>
            <Text style={settingsStyles.rowTitle}>On this computer</Text>
            <Text style={settingsStyles.rowHint} testID="host-page-data-summary">
              {summaryLine(summary)}
            </Text>
            {summary.error ? <Text style={settingsStyles.rowError}>{summary.error}</Text> : null}
            {notice ? (
              <Text style={settingsStyles.rowHint} testID="host-page-data-notice">
                {notice}
              </Text>
            ) : null}
            {error ? (
              <Text style={settingsStyles.rowError} testID="host-page-data-error">
                {error instanceof Error ? error.message : String(error)}
              </Text>
            ) : null}
          </View>
        </View>

        <View style={[settingsStyles.row, settingsStyles.rowBorder]}>
          <View style={settingsStyles.rowContent}>
            <Text style={settingsStyles.rowTitle}>Export</Text>
            <Text style={settingsStyles.rowHint}>
              One .tar.gz with bots, chats, media and settings. Passwords and sign-ins stay on the
              computer.
            </Text>
          </View>
          <Button
            size="sm"
            variant="outline"
            disabled={busy}
            onPress={handleExport}
            testID="host-page-data-export"
          >
            {bot ? `Export ${bot}` : "Export all"}
          </Button>
        </View>

        {summary.exports.slice(0, 3).map((file) => (
          <ExportRow key={file.file} file={file} onDownload={download} />
        ))}

        {summary.bots.length > 0 ? (
          <View style={[settingsStyles.row, settingsStyles.rowBorder]}>
            <View style={settingsStyles.rowContent}>
              <Text style={settingsStyles.rowTitle}>Choose a bot</Text>
              <View style={styles.chips}>
                {summary.bots.map((name) => (
                  <BotChip key={name} name={name} selected={bot === name} onChoose={handleChoose} />
                ))}
              </View>
            </View>
          </View>
        ) : null}

        {bot ? (
          <View style={[settingsStyles.row, settingsStyles.rowBorder]}>
            <View style={settingsStyles.rowContent}>
              <Text style={settingsStyles.rowTitle}>Erase {bot}</Text>
              <Text style={settingsStyles.rowHint}>
                Deletes its folder, chats, transcripts, images and usage lines. This cannot be
                undone: export first. Type {bot} to confirm.
              </Text>
              <FormTextInput
                initialValue=""
                resetKey={bot}
                onChangeText={setTyped}
                placeholder={bot}
                autoCapitalize="none"
                autoCorrect={false}
                testID="host-page-data-confirm"
              />
            </View>
            <Button
              size="sm"
              variant="destructive"
              disabled={!canErase({ bot, typed, busy })}
              onPress={handleErase}
              testID="host-page-data-erase"
            >
              Erase
            </Button>
          </View>
        ) : null}
      </View>
    </SettingsSection>
  );
}

function ExportRow({
  file,
  onDownload,
}: {
  file: DataExportFile;
  onDownload: (file: DataExportFile) => void;
}) {
  const handlePress = useCallback(() => onDownload(file), [onDownload, file]);
  return (
    <View style={[settingsStyles.row, settingsStyles.rowBorder]}>
      <View style={settingsStyles.rowContent}>
        <Text style={settingsStyles.rowHint}>
          {file.name} · {formatBytes(file.bytes)}
        </Text>
      </View>
      <Button size="sm" variant="ghost" onPress={handlePress}>
        Download
      </Button>
    </View>
  );
}

function BotChip({
  name,
  selected,
  onChoose,
}: {
  name: string;
  selected: boolean;
  onChoose: (name: string) => void;
}) {
  const handlePress = useCallback(() => onChoose(name), [onChoose, name]);
  return (
    <Button
      size="sm"
      variant={selected ? "default" : "outline"}
      onPress={handlePress}
      testID={`host-page-data-bot-${name}`}
    >
      {name}
    </Button>
  );
}

const styles = StyleSheet.create({
  chips: { flexDirection: "row", flexWrap: "wrap", gap: 6, marginTop: 6 },
});
