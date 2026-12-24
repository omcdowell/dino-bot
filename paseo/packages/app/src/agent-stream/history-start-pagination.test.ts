import { describe, expect, it } from "vitest";
import {
  createHistoryStartPaginationState,
  evaluateHistoryStartPagination,
  isHistoryStartLoadingOperation,
  rearmHistoryStartPagination,
  settleHistoryStartPagination,
  type HistoryStartPaginationInput,
  type HistoryStartPaginationState,
} from "./history-start-pagination";

function createArmedHistoryStartPaginationState() {
  return rearmHistoryStartPagination(createHistoryStartPaginationState());
}

const visibleHistoryStart: HistoryStartPaginationInput = {
  distanceFromHistoryStart: 0,
  hasOlderHistory: true,
  isLoadingOlderHistory: false,
  isReady: true,
  progressKey: "epoch-1:20",
  connectionEpoch: 1,
  finishedRequest: null,
};

/** The render in which `state`'s request is over. */
function requestOver(state: HistoryStartPaginationState): HistoryStartPaginationInput {
  if (state.status !== "loading") throw new Error(`no request in ${state.status}`);
  return { ...visibleHistoryStart, finishedRequest: state };
}

describe("history start pagination", () => {
  it("treats locally revealed history as progress before remote pagination", () => {
    const first = evaluateHistoryStartPagination(
      createArmedHistoryStartPaginationState(),
      visibleHistoryStart,
    );
    const localReveal = evaluateHistoryStartPagination(first.state, {
      ...visibleHistoryStart,
      progressKey: "epoch-1:20:local-60",
    });

    expect(first.shouldLoad).toBe(true);
    expect(localReveal.state).toEqual({
      status: "settling",
      loadedProgressKey: "epoch-1:20:local-60",
    });
  });
  it("waits for user scroll intent before loading", () => {
    const dormant = createHistoryStartPaginationState();
    const evaluated = evaluateHistoryStartPagination(dormant, visibleHistoryStart);

    expect(evaluated).toEqual({ state: { status: "dormant" }, shouldLoad: false });
  });

  it("waits for anchored page geometry before authorizing another page", () => {
    const first = evaluateHistoryStartPagination(
      createArmedHistoryStartPaginationState(),
      visibleHistoryStart,
    );
    const inFlight = evaluateHistoryStartPagination(first.state, {
      ...visibleHistoryStart,
      isLoadingOlderHistory: true,
    });
    const pageApplied = evaluateHistoryStartPagination(inFlight.state, {
      ...visibleHistoryStart,
      isLoadingOlderHistory: true,
      progressKey: "epoch-1:10",
    });

    expect([first.shouldLoad, inFlight.shouldLoad, pageApplied.shouldLoad]).toEqual([
      true,
      false,
      false,
    ]);
    expect(pageApplied.state).toEqual({ status: "settling", loadedProgressKey: "epoch-1:10" });
  });

  it("loads one page each time anchored geometry leaves and returns to history start", () => {
    const first = evaluateHistoryStartPagination(
      createArmedHistoryStartPaginationState(),
      visibleHistoryStart,
    );
    const pageApplied = evaluateHistoryStartPagination(first.state, {
      ...visibleHistoryStart,
      progressKey: "epoch-1:10",
    });
    const settledAway = settleHistoryStartPagination(pageApplied.state, {
      ...visibleHistoryStart,
      distanceFromHistoryStart: 300,
      progressKey: "epoch-1:10",
    });
    const returned = evaluateHistoryStartPagination(settledAway.state, {
      ...visibleHistoryStart,
      progressKey: "epoch-1:10",
    });

    expect([
      first.shouldLoad,
      pageApplied.shouldLoad,
      settledAway.shouldLoad,
      returned.shouldLoad,
    ]).toEqual([true, false, false, true]);
  });

  it("continues the same loading operation when anchored geometry remains at history start", () => {
    const first = evaluateHistoryStartPagination(
      createArmedHistoryStartPaginationState(),
      visibleHistoryStart,
    );
    const pageApplied = evaluateHistoryStartPagination(first.state, {
      ...visibleHistoryStart,
      progressKey: "epoch-1:10",
    });
    const continued = settleHistoryStartPagination(pageApplied.state, {
      ...visibleHistoryStart,
      progressKey: "epoch-1:10",
    });

    expect(continued.shouldLoad).toBe(true);
    expect(isHistoryStartLoadingOperation(first.state)).toBe(true);
    expect(isHistoryStartLoadingOperation(pageApplied.state)).toBe(true);
    expect(isHistoryStartLoadingOperation(continued.state)).toBe(true);
  });

  it("latches a request that finishes without cursor progress", () => {
    const first = evaluateHistoryStartPagination(
      createArmedHistoryStartPaginationState(),
      visibleHistoryStart,
    );
    const over = requestOver(first.state);
    const finished = evaluateHistoryStartPagination(first.state, over);
    const duplicate = evaluateHistoryStartPagination(finished.state, over);
    const away = evaluateHistoryStartPagination(duplicate.state, {
      ...over,
      distanceFromHistoryStart: 300,
    });

    expect(finished.state).toEqual({ status: "latched", connectionEpoch: 1 });
    expect([finished.shouldLoad, duplicate.shouldLoad, away.shouldLoad]).toEqual([
      false,
      false,
      false,
    ]);
    expect(away.state).toEqual({ status: "ready" });
  });

  it("allows another user attempt after a request finishes without progress", () => {
    const first = evaluateHistoryStartPagination(
      createArmedHistoryStartPaginationState(),
      visibleHistoryStart,
    );
    const over = requestOver(first.state);
    const failed = evaluateHistoryStartPagination(first.state, over);
    const retried = evaluateHistoryStartPagination(rearmHistoryStartPagination(failed.state), over);
    // The first request's end says nothing about the second one.
    const waiting = evaluateHistoryStartPagination(retried.state, over);

    expect(retried.shouldLoad).toBe(true);
    expect(waiting.state).toBe(retried.state);
  });

  it("asks again on the next connection when a cut one ended the request, without a scroll", () => {
    const first = evaluateHistoryStartPagination(
      createArmedHistoryStartPaginationState(),
      visibleHistoryStart,
    );
    const over = requestOver(first.state);
    const cut = evaluateHistoryStartPagination(first.state, over);
    const stillDown = evaluateHistoryStartPagination(cut.state, over);
    const syncing = evaluateHistoryStartPagination(stillDown.state, {
      ...over,
      connectionEpoch: 2,
      hasOlderHistory: false,
    });
    const back = evaluateHistoryStartPagination(syncing.state, { ...over, connectionEpoch: 2 });
    // Once per connection: a request that brings nothing on the new one waits for the reader.
    const again = evaluateHistoryStartPagination(back.state, {
      ...requestOver(back.state),
      connectionEpoch: 2,
    });

    expect([cut.shouldLoad, stillDown.shouldLoad, syncing.shouldLoad]).toEqual([
      false,
      false,
      false,
    ]);
    expect(back.shouldLoad).toBe(true);
    expect(again).toEqual({ state: { status: "latched", connectionEpoch: 2 }, shouldLoad: false });
  });

  it("asks again at once when the next connection is made before the cut request is over", () => {
    const first = evaluateHistoryStartPagination(
      createArmedHistoryStartPaginationState(),
      visibleHistoryStart,
    );
    const over = evaluateHistoryStartPagination(first.state, {
      ...requestOver(first.state),
      connectionEpoch: 2,
    });

    expect(over.shouldLoad).toBe(true);
    expect(over.state).toMatchObject({ status: "loading", connectionEpoch: 2 });
  });

  it("settles a request whose page arrives in the render that ends it", () => {
    const first = evaluateHistoryStartPagination(
      createArmedHistoryStartPaginationState(),
      visibleHistoryStart,
    );
    const applied = evaluateHistoryStartPagination(first.state, {
      ...requestOver(first.state),
      progressKey: "epoch-1:10",
    });

    expect(applied.state).toEqual({ status: "settling", loadedProgressKey: "epoch-1:10" });
  });

  it("does not mistake repeated edge observations for a finished request", () => {
    const first = evaluateHistoryStartPagination(
      createArmedHistoryStartPaginationState(),
      visibleHistoryStart,
    );
    const repeated = evaluateHistoryStartPagination(first.state, visibleHistoryStart);

    expect(repeated.state).toBe(first.state);
    expect(repeated.shouldLoad).toBe(false);
  });

  it("waits while history loading is unavailable or already active", () => {
    const state = createArmedHistoryStartPaginationState();

    expect([
      evaluateHistoryStartPagination(state, { ...visibleHistoryStart, isReady: false }).shouldLoad,
      evaluateHistoryStartPagination(state, { ...visibleHistoryStart, hasOlderHistory: false })
        .shouldLoad,
      evaluateHistoryStartPagination(state, { ...visibleHistoryStart, isLoadingOlderHistory: true })
        .shouldLoad,
      evaluateHistoryStartPagination(state, { ...visibleHistoryStart, progressKey: null })
        .shouldLoad,
    ]).toEqual([false, false, false, false]);
  });
});
