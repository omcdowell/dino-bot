// Types for data-root.mjs (a byte-identical copy of the installer's lib/data-root.mjs).
export interface DataPaths {
  root: string;
  config: string;
  readme: string;
  index: string;
  exports: string;
  secrets: string;
  logs: string;
  cache: string;
  data: string;
  bots: string;
  chats: string;
  ledger: string;
  media: string;
  engines: string;
  migration: string;
  legacyBots: string;
}
export function dinobotHome(env?: NodeJS.ProcessEnv): string;
export function dataPaths(env?: NodeJS.ProcessEnv, root?: string): DataPaths;
export function realDir(p: string): string;
export function sameDir(a: string, b: string): boolean;
export function botsRoot(env?: NodeJS.ProcessEnv, root?: string): string;
