/**
 * The home "⋯" menu's requests (New bot, New group chat, Archived) -> the home that opens the sheet.
 *
 * The menu entries are module-level (`mobileHomeMenu` in index.client.tsx) and their `onSelect` gets
 * no screen, so the request goes through this hub. Exactly one mounted home answers: the one mounted
 * last, which is the one on top of the stack. Delivering to every mounted home opened one sheet per
 * home: phone apps before the host-stack fix kept an extra home mounted after each home -> group ->
 * Back, and "Archived" then opened 3+ sheets stacked (reported 11 Dec).
 * Pure: no React or React Native, so it runs under `tsx --test`.
 */
export type ManageRequest = "new-bot" | "new-group" | "archived";

export interface ManageRequestHub {
  /** A home mounted: it answers requests until it unmounts, or until a home mounted after it does. */
  subscribe(onRequest: (request: ManageRequest) => void): () => void;
  /** Delivers to the newest mounted home only. False when no home is mounted. */
  request(request: ManageRequest): boolean;
}

export function createManageRequestHub(): ManageRequestHub {
  // Mount order, oldest first. A home that re-subscribes keeps its place (see useManageRequests).
  const homes: Array<{ onRequest: (request: ManageRequest) => void }> = [];
  return {
    subscribe(onRequest) {
      const entry = { onRequest };
      homes.push(entry);
      return () => {
        const at = homes.indexOf(entry);
        if (at >= 0) homes.splice(at, 1);
      };
    },
    request(request) {
      const top = homes[homes.length - 1];
      if (!top) return false;
      top.onRequest(request);
      return true;
    },
  };
}
