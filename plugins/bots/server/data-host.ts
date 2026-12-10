/**
 * Settings → Your data, host side. Loads DinoBot's installer module
 * (DINOBOT_HOME/app/installer/lib/data-commands.mjs), the code behind `dinobot data export|delete`,
 * so the phone and the command do the same thing. Null on a plain Paseo host.
 */
import { existsSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

interface DataPathsLike {
  root: string;
}
interface ExportResult {
  file: string;
  bytes: number;
  files: number;
  chats: number;
}
interface DeleteResult {
  chats: string[];
  paths: string[];
  bytes: number;
  ledgerLines: number;
}
interface SummaryResult {
  root: string;
  bots: string[];
  chats: number;
  bytes: { bots: number; chats: number; media: number; ledger: number };
  exports: { file: string; name: string; bytes: number }[];
}
export interface DataCommands {
  paths(env: NodeJS.ProcessEnv): DataPathsLike;
  summary(p: DataPathsLike): SummaryResult;
  exportData(p: DataPathsLike, opts: { bot: string | null; withSecrets: false }): ExportResult;
  deleteData(p: DataPathsLike, scope: { bot: string }, opts: { env: NodeJS.ProcessEnv }): Promise<DeleteResult>;
}

const EMPTY = { bots: 0, chats: 0, media: 0, ledger: 0 };

export class DataHost {
  private mod: Promise<DataCommands | null> | null = null;
  constructor(private readonly env: NodeJS.ProcessEnv = process.env) {}

  host(): Promise<DataCommands | null> {
    if (!this.mod) {
      const home = this.env.DINOBOT_HOME;
      const file = home ? join(home, "app", "installer", "lib", "data-commands.mjs") : "";
      this.mod = file && existsSync(file) ? (import(pathToFileURL(file).href) as Promise<DataCommands>) : Promise.resolve(null);
    }
    return this.mod;
  }

  private async need(): Promise<{ m: DataCommands; p: DataPathsLike }> {
    const m = await this.host();
    if (!m) throw new Error("Export and delete need DinoBot's host setup (DINOBOT_HOME).");
    return { m, p: m.paths(this.env) };
  }

  async summary() {
    const m = await this.host();
    if (!m) return { available: false, root: null, bots: [], chats: 0, bytes: EMPTY, exports: [], error: null };
    try {
      return { available: true, error: null, ...m.summary(m.paths(this.env)) };
    } catch (e) {
      return { available: true, root: null, bots: [], chats: 0, bytes: EMPTY, exports: [], error: (e as Error).message };
    }
  }

  async exportData(bot: string | null) {
    const { m, p } = await this.need();
    const r = m.exportData(p, { bot, withSecrets: false });
    return { file: r.file, name: r.file.split("/").pop() ?? r.file, bytes: r.bytes, files: r.files, chats: r.chats };
  }

  async deleteBot(bot: string) {
    const { m, p } = await this.need();
    const r = await m.deleteData(p, { bot }, { env: this.env });
    return { ok: true as const, chats: r.chats.length, paths: r.paths.length, bytes: r.bytes, ledgerLines: r.ledgerLines };
  }
}
