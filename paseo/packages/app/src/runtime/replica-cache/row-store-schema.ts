/**
 * Changing this drops every row, the device's outbox and drafts included (R10). New row kinds do
 * not need a bump: the SQLite store widens its CHECK in place and IndexedDB has none.
 */
export const REPLICA_ROW_STORE_SCHEMA_VERSION = 2;

export const REPLICA_SINGLETON_ROW_ID = "singleton";

/**
 * Every row kind, in the order the SQLite CHECK lists them. Kept here, not in row-store.ts, because
 * row-store.web.ts stands in for row-store.ts on the web build and re-exports only its types.
 */
export const REPLICA_ROW_KINDS = [
  "agent",
  "workspace",
  "project",
  "timeline",
  "timeline_page",
  "checkpoint",
  /** B2b: a tool call's full body, id = the daemon's bodyHash. Budgeted by DurableBodyCache. */
  "body",
  /**
   * R10 sync_cursors: a collection cursor `{e, s}`, id = "heads" or "chat:<agentId>". Written in
   * the same transaction as the rows it covers, so a stored cursor never runs ahead of them.
   */
  "cursor",
  /** R10: the outbox (id = its storage key), serverId = DEVICE_SERVER_ID. Never evicted. */
  "outbox",
  /** R10: the drafts (id = their storage key), serverId = DEVICE_SERVER_ID. Never evicted. */
  "draft",
] as const;
export type ReplicaRowKindName = (typeof REPLICA_ROW_KINDS)[number];

/**
 * R10: rows that belong to this device, not to a host (outbox, drafts). Host pruning, host
 * eviction and the cache budget never touch them.
 */
export const DEVICE_SERVER_ID = "@device";
