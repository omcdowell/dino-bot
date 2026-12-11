import { create } from "zustand";
import type { SudoRequest } from "@getpaseo/protocol/messages";

/**
 * Open sudo requests per host (server_info.features.sudoApproval), as the daemon last sent them.
 * Never holds a password: the sheet keeps the typed one in a ref until it sends the answer.
 */
export interface SudoRequestsState {
  byHost: Record<string, SudoRequest[]>;
  /** Requests put off with "Later" on this device; they stay open on the host until answered. */
  laterIds: Record<string, true>;
  setHostRequests: (serverId: string, requests: SudoRequest[]) => void;
  clearHost: (serverId: string) => void;
  later: (sudoRequestId: string) => void;
  /** A tap on a sudo push: show every open request again. */
  showAll: () => void;
}

export const useSudoRequestsStore = create<SudoRequestsState>()((set) => ({
  byHost: {},
  laterIds: {},
  setHostRequests: (serverId, requests) =>
    set((state) => ({
      byHost: { ...state.byHost, [serverId]: requests },
      laterIds: pruneLater(state.laterIds, { ...state.byHost, [serverId]: requests }),
    })),
  clearHost: (serverId) =>
    set((state) => {
      if (!(serverId in state.byHost)) return state;
      const byHost = { ...state.byHost };
      delete byHost[serverId];
      return { byHost, laterIds: pruneLater(state.laterIds, byHost) };
    }),
  later: (sudoRequestId) =>
    set((state) => ({ laterIds: { ...state.laterIds, [sudoRequestId]: true } })),
  showAll: () => set({ laterIds: {} }),
}));

function pruneLater(
  laterIds: Record<string, true>,
  byHost: Record<string, SudoRequest[]>,
): Record<string, true> {
  const open = new Set(Object.values(byHost).flatMap((requests) => requests.map((r) => r.id)));
  const next: Record<string, true> = {};
  for (const id of Object.keys(laterIds)) if (open.has(id)) next[id] = true;
  return next;
}

export interface PendingSudoRequest {
  serverId: string;
  request: SudoRequest;
  /** Other requests still waiting after this one (all hosts). */
  othersWaiting: number;
}

/** The oldest open request not put off, or null. */
export function selectNextSudoRequest(
  state: Pick<SudoRequestsState, "byHost" | "laterIds">,
): PendingSudoRequest | null {
  const pending = Object.entries(state.byHost)
    .flatMap(([serverId, requests]) => requests.map((request) => ({ serverId, request })))
    .filter(({ request }) => !state.laterIds[request.id])
    .sort((a, b) => a.request.createdAt.localeCompare(b.request.createdAt));
  const first = pending[0];
  return first ? { ...first, othersWaiting: pending.length - 1 } : null;
}
