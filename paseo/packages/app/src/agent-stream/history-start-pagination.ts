export const HISTORY_START_THRESHOLD_PX = 96;

/** One request for older history. The object is the request's identity. */
export interface HistoryStartRequest {
  status: "loading";
  requestedProgressKey: string;
  /** The connection it was asked on. */
  connectionEpoch: number | null;
}

export type HistoryStartPaginationState =
  | { status: "dormant" }
  | { status: "ready" }
  | HistoryStartRequest
  | { status: "settling"; loadedProgressKey: string }
  /** Waits for the reader to scroll, or for another connection than the one it was asked on. */
  | { status: "latched"; connectionEpoch: number | null };

export interface HistoryStartPaginationInput {
  distanceFromHistoryStart: number;
  hasOlderHistory: boolean;
  isLoadingOlderHistory: boolean;
  isReady: boolean;
  progressKey: string | null;
  /** Goes up each time the host's connection is made, so not while it is down. */
  connectionEpoch: number | null;
  /**
   * The last request that is over, whatever came of it. Must come from the same render as
   * `progressKey`: what a request brought is committed no later than its end.
   */
  finishedRequest: HistoryStartRequest | null;
}

export interface HistoryStartPaginationTransition {
  state: HistoryStartPaginationState;
  shouldLoad: boolean;
}

export function createHistoryStartPaginationState(): HistoryStartPaginationState {
  return { status: "dormant" };
}

export function isHistoryStartLoadingOperation(state: HistoryStartPaginationState): boolean {
  return state.status === "loading" || state.status === "settling";
}

export function rearmHistoryStartPagination(
  state: HistoryStartPaginationState,
): HistoryStartPaginationState {
  return state.status === "dormant" || state.status === "latched" ? { status: "ready" } : state;
}

export function evaluateHistoryStartPagination(
  state: HistoryStartPaginationState,
  input: HistoryStartPaginationInput,
): HistoryStartPaginationTransition {
  if (state.status === "dormant") {
    return { state, shouldLoad: false };
  }
  if (state.status === "loading") {
    if (input.progressKey !== null && input.progressKey !== state.requestedProgressKey) {
      return {
        state: { status: "settling", loadedProgressKey: input.progressKey },
        shouldLoad: false,
      };
    }
    if (input.finishedRequest === state) {
      const latched: HistoryStartPaginationState = {
        status: "latched",
        connectionEpoch: state.connectionEpoch,
      };
      // The connection it was asked on may have been replaced before the request was over.
      return evaluateHistoryStartPagination(latched, input);
    }
    return { state, shouldLoad: false };
  }

  if (state.status === "settling") {
    return { state, shouldLoad: false };
  }

  const isAtHistoryStart = input.distanceFromHistoryStart <= HISTORY_START_THRESHOLD_PX;
  if (!isAtHistoryStart) {
    return state.status === "ready"
      ? { state, shouldLoad: false }
      : { state: { status: "ready" }, shouldLoad: false };
  }
  // A cut connection fails the request while the reader waits at the top: a new connection asks
  // again, without a scroll.
  if (state.status === "latched" && input.connectionEpoch !== state.connectionEpoch) {
    return evaluateHistoryStartPagination({ status: "ready" }, input);
  }
  if (
    state.status === "latched" ||
    !input.isReady ||
    !input.hasOlderHistory ||
    input.isLoadingOlderHistory ||
    input.progressKey === null
  ) {
    return { state, shouldLoad: false };
  }
  return {
    state: {
      status: "loading",
      requestedProgressKey: input.progressKey,
      connectionEpoch: input.connectionEpoch,
    },
    shouldLoad: true,
  };
}

export function settleHistoryStartPagination(
  state: HistoryStartPaginationState,
  input: HistoryStartPaginationInput,
): HistoryStartPaginationTransition {
  if (state.status !== "settling") {
    return { state, shouldLoad: false };
  }
  const isAtHistoryStart = input.distanceFromHistoryStart <= HISTORY_START_THRESHOLD_PX;
  if (
    !isAtHistoryStart ||
    !input.isReady ||
    !input.hasOlderHistory ||
    input.isLoadingOlderHistory ||
    input.progressKey === null
  ) {
    return {
      state: isAtHistoryStart
        ? { status: "latched", connectionEpoch: input.connectionEpoch }
        : { status: "ready" },
      shouldLoad: false,
    };
  }
  return {
    state: {
      status: "loading",
      requestedProgressKey: input.progressKey,
      connectionEpoch: input.connectionEpoch,
    },
    shouldLoad: true,
  };
}
