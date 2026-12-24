import { randomUUID } from "node:crypto";
import {
  TimelineProjection,
  selectProjectedTimelinePage,
  type ProjectedTimelinePageSelection,
  type ProjectedTimelineRow,
} from "./timeline-projection.js";
import type { AgentTimelineItem } from "./agent-sdk-types.js";
import type {
  AgentTimelineFetchOptions,
  AgentTimelineFetchResult,
  AgentTimelineRow,
  AgentTimelineRowPosition,
} from "./agent-timeline-store-types.js";

export interface SeedAgentTimelineOptions {
  items?: readonly AgentTimelineItem[];
  rows?: readonly AgentTimelineRow[];
  epoch?: string;
  nextSeq?: number;
  timestamp?: string;
}

interface AgentTimelineState {
  epoch: string;
  projection: TimelineProjection;
  minSeq: number;
  nextSeq: number;
}
const DEFAULT_TIMELINE_FETCH_LIMIT = 200;
/** At most this many rows per bodies request. */
export const TIMELINE_BODY_MAX_ROWS = 200;

export interface TimelineBodyKeys {
  seqs?: readonly (readonly [number, number])[];
  callIds?: readonly string[];
}

export interface TimelineBodyLookup {
  rows: ProjectedTimelineRow[];
  /** Keys with no row: callIds, and the first seq of empty ranges. */
  missing: (number | string)[];
}

export function findTimelineBodyRows(
  projection: TimelineProjection,
  keys: TimelineBodyKeys,
): TimelineBodyLookup {
  const rows: ProjectedTimelineRow[] = [];
  const seen = new Set<number>();
  const missing: (number | string)[] = [];
  const add = (row: ProjectedTimelineRow) => {
    if (seen.has(row.seqStart) || rows.length >= TIMELINE_BODY_MAX_ROWS) return;
    seen.add(row.seqStart);
    rows.push(row);
  };
  for (const [from, to] of keys.seqs ?? []) {
    const found = projection.findBySeqRange(from, to, TIMELINE_BODY_MAX_ROWS);
    if (found.length === 0) missing.push(from);
    found.forEach(add);
  }
  for (const callId of keys.callIds ?? []) {
    const row = projection.findByIdentity(callId);
    if (row) add(row);
    else missing.push(callId);
  }
  return { rows, missing };
}
function cloneRow<T extends AgentTimelineRow>(row: T): T {
  return { ...row };
}

/** The tail page from the live projection (no re-projection of the history). */
function tailPage(
  projection: TimelineProjection,
  bounds: { maxSeq: number },
  limit: number,
): ProjectedTimelinePageSelection {
  const tail = projection.selectTail(Math.max(0, Math.floor(limit)));
  if (tail.rows.length === 0) {
    return { entries: [], startSeq: null, endSeq: null, hasOlder: false, hasNewer: false };
  }
  return {
    entries: tail.rows,
    startSeq: tail.rows[0].seqStart,
    endSeq: bounds.maxSeq,
    hasOlder: tail.hasOlder,
    hasNewer: false,
  };
}

export class InMemoryAgentTimelineStore {
  private readonly states = new Map<string, AgentTimelineState>();

  has(agentId: string): boolean {
    return this.states.has(agentId);
  }

  initialize(agentId: string, options?: SeedAgentTimelineOptions): void {
    const timestamp = options?.timestamp ?? new Date().toISOString();
    const rows = options?.rows?.length
      ? options.rows.map(cloneRow)
      : this.buildRowsFromItems(options?.items ?? [], options?.nextSeq ?? 1, timestamp);
    const nextSeq = rows.reduce((next, row) => Math.max(next, row.seq + 1), options?.nextSeq ?? 1);
    const projection = new TimelineProjection();
    for (const row of rows) projection.append(row);
    this.states.set(agentId, {
      epoch: options?.epoch ?? randomUUID(),
      projection,
      minSeq: projection.getRows()[0]?.seqStart ?? 0,
      nextSeq,
    });
  }

  delete(agentId: string): void {
    this.states.delete(agentId);
  }

  getItems(agentId: string): AgentTimelineItem[] {
    return this.requireState(agentId)
      .projection.getRows()
      .map((row) => row.item);
  }

  /** Retained (projected) rows, without copying them. */
  rowCount(agentId: string): number {
    return this.requireState(agentId).projection.rowCount;
  }

  getRows(agentId: string): ProjectedTimelineRow[] {
    return this.requireState(agentId).projection.getRows().map(cloneRow);
  }

  getSubmittedUserMessage(agentId: string, clientMessageId: string): AgentTimelineRow | null {
    const row = this.requireState(agentId)
      .projection.getRows()
      .find(
        (candidate) =>
          candidate.item.type === "user_message" &&
          candidate.item.clientMessageId === clientMessageId,
      );
    return row ? cloneRow(row) : null;
  }

  enrichSubmittedUserMessage(
    agentId: string,
    clientMessageId: string,
    providerMessageId: string,
  ): AgentTimelineRow | null {
    return this.requireState(agentId).projection.enrichSubmittedUserMessage(
      clientMessageId,
      providerMessageId,
    );
  }

  /** PS2 bodies: rows by seq ranges and callIds, without cloning the whole timeline. */
  findRows(agentId: string, keys: TimelineBodyKeys): TimelineBodyLookup {
    return findTimelineBodyRows(this.requireState(agentId).projection, keys);
  }

  getEpoch(agentId: string): string {
    return this.requireState(agentId).epoch;
  }

  fetch(agentId: string, options?: AgentTimelineFetchOptions): AgentTimelineFetchResult {
    const state = this.requireState(agentId);
    const direction = options?.direction ?? "tail";
    const cursor = options?.cursor;
    const window = { minSeq: state.minSeq, maxSeq: state.nextSeq - 1, nextSeq: state.nextSeq };
    const staleCursor = cursor !== undefined && cursor.epoch !== state.epoch;
    const gap =
      !staleCursor &&
      direction === "after" &&
      cursor !== undefined &&
      state.projection.rowCount > 0 &&
      cursor.seq < state.minSeq - 1;
    const reset = staleCursor || gap;
    const limit = options?.limit ?? DEFAULT_TIMELINE_FETCH_LIMIT;
    const page =
      reset || direction === "tail"
        ? tailPage(state.projection, window, limit)
        : selectProjectedTimelinePage({
            rows: state.projection.getRows(),
            bounds: window,
            direction,
            cursorSeq: cursor?.seq,
            limit,
          });
    return {
      epoch: state.epoch,
      direction,
      reset,
      staleCursor,
      gap,
      window,
      hasOlder: page.hasOlder,
      hasNewer: page.hasNewer,
      startSeq: page.startSeq,
      endSeq: page.endSeq,
      rows: page.entries.map((entry) => Object.assign({ seq: entry.seqEnd }, entry)),
    };
  }

  append(
    agentId: string,
    item: AgentTimelineItem,
    options?: {
      timestamp?: string;
      providerMessageId?: string;
      turnId?: string;
      position?: AgentTimelineRowPosition;
    },
  ): AgentTimelineRow {
    const state = this.requireState(agentId);
    // A position the timeline is already past (a second copy of the row) is an ordinary next row.
    const position =
      options?.position && options.position.start >= state.nextSeq ? options.position : null;
    const row: AgentTimelineRow = {
      seq: position?.end ?? state.nextSeq,
      timestamp: options?.timestamp ?? new Date().toISOString(),
      item,
      ...(options?.turnId ? { turnId: options.turnId } : {}),
      ...(options?.providerMessageId ? { providerMessageId: options.providerMessageId } : {}),
      ...(position
        ? {
            seqStart: position.start,
            seqEnd: position.end,
            sourceSeqRanges: [{ startSeq: position.start, endSeq: position.end }],
            collapsed: [],
          }
        : {}),
    };
    state.nextSeq = row.seq + 1;
    if (state.minSeq === 0) state.minSeq = position?.start ?? row.seq;
    state.projection.append(row);
    return cloneRow(row);
  }

  getLastItem(agentId: string): AgentTimelineItem | null {
    const state = this.requireState(agentId);
    return state.projection.getRows().find((row) => row.seqEnd === state.nextSeq - 1)?.item ?? null;
  }

  getLastAssistantMessage(agentId: string): string | null {
    const row = this.requireState(agentId)
      .projection.getRows()
      .findLast((candidate) => candidate.item.type === "assistant_message");
    return row?.item.type === "assistant_message" ? row.item.text : null;
  }

  private requireState(agentId: string): AgentTimelineState {
    const state = this.states.get(agentId);
    if (!state) {
      throw new Error(`Unknown agent '${agentId}'`);
    }
    return state;
  }

  private buildRowsFromItems(
    items: readonly AgentTimelineItem[],
    startSeq: number,
    timestamp: string,
  ): AgentTimelineRow[] {
    let nextSeq = startSeq;
    return items.map((item) => {
      const row: AgentTimelineRow = {
        seq: nextSeq,
        timestamp,
        item,
      };
      nextSeq += 1;
      return row;
    });
  }
}
