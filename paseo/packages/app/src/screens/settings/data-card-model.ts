/**
 * Settings → Your data (DinoBot hosts): export everything or one bot as a .tar.gz and erase a bot.
 * The host side is the bots plugin's data.* RPCs (plugins/bots/shared/data-rpc.ts), which run the
 * same code as `dinobot data export|delete`. Hidden when the host does not answer data.summary.
 */
export const DATA_RPC = {
  pluginId: "bots",
  summary: "data.summary",
  export: "data.export",
  delete: "data.delete",
} as const;

export interface DataSummary {
  root: string | null;
  bots: string[];
  chats: number;
  bytes: { bots: number; chats: number; media: number; ledger: number };
  exports: DataExportFile[];
  error: string | null;
}

export interface DataExportFile {
  file: string;
  name: string;
  bytes: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

const num = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? v : 0);

export function parseExportFile(value: unknown): DataExportFile | null {
  if (!isRecord(value) || typeof value.file !== "string" || typeof value.name !== "string")
    return null;
  return { file: value.file, name: value.name, bytes: num(value.bytes) };
}

/** data.summary's answer, or null when the host has no data commands (plain Paseo host). */
export function parseDataSummary(value: unknown): DataSummary | null {
  if (!isRecord(value) || value.available !== true) return null;
  const bytes = isRecord(value.bytes) ? value.bytes : {};
  return {
    root: typeof value.root === "string" ? value.root : null,
    bots: Array.isArray(value.bots)
      ? value.bots.filter((b): b is string => typeof b === "string")
      : [],
    chats: num(value.chats),
    bytes: {
      bots: num(bytes.bots),
      chats: num(bytes.chats),
      media: num(bytes.media),
      ledger: num(bytes.ledger),
    },
    exports: Array.isArray(value.exports)
      ? value.exports.map(parseExportFile).filter((f): f is DataExportFile => f !== null)
      : [],
    error: typeof value.error === "string" ? value.error : null,
  };
}

export function formatBytes(n: number): string {
  if (n >= 1e9) return `${(n / 1e9).toFixed(1)} GB`;
  if (n >= 1e6) return `${(n / 1e6).toFixed(1)} MB`;
  if (n >= 1e3) return `${Math.round(n / 1e3)} kB`;
  return `${n} B`;
}

/** One line under the card title: what there is and how big. */
export function summaryLine(s: DataSummary): string {
  const total = s.bytes.bots + s.bytes.chats + s.bytes.media + s.bytes.ledger;
  const bots = `${s.bots.length} bot${s.bots.length === 1 ? "" : "s"}`;
  const chats = `${s.chats} chat${s.chats === 1 ? "" : "s"}`;
  return `${bots}, ${chats}, ${formatBytes(total)} on ${s.root ?? "the host"}.`;
}

/** The erase button is live only when the typed name is the chosen bot's. */
export function canErase(input: { bot: string | null; typed: string; busy: boolean }): boolean {
  return !input.busy && input.bot !== null && input.typed.trim() === input.bot;
}
