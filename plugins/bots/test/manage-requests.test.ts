import { test } from "node:test";
import assert from "node:assert/strict";
import { createManageRequestHub, type ManageRequest } from "../client/manage-requests";

/** A mounted home: records the sheets it opened. */
function home(hub: ReturnType<typeof createManageRequestHub>) {
  const opened: ManageRequest[] = [];
  const unmount = hub.subscribe((request) => opened.push(request));
  return { opened, unmount };
}

test("Archived opens one sheet when three homes are mounted (the reported stacked sheets)", () => {
  const hub = createManageRequestHub();
  // Phone apps before the host-stack fix: home -> group -> Back left one more home mounted each time.
  const homes = [home(hub), home(hub), home(hub)];
  assert.equal(hub.request("archived"), true);
  const opened = homes.flatMap((h) => h.opened);
  assert.deepEqual(opened, ["archived"]);
  // The newest home, the one on show, answers.
  assert.deepEqual(homes[2].opened, ["archived"]);
});

test("when the top home unmounts, the home under it answers", () => {
  const hub = createManageRequestHub();
  const bottom = home(hub);
  const top = home(hub);
  top.unmount();
  hub.request("new-bot");
  assert.deepEqual(bottom.opened, ["new-bot"]);
  assert.deepEqual(top.opened, []);
});

test("no home mounted: the request is dropped, not queued", () => {
  const hub = createManageRequestHub();
  assert.equal(hub.request("new-group"), false);
  const later = home(hub);
  assert.deepEqual(later.opened, []);
});

test("unmounting twice is harmless and leaves other homes subscribed", () => {
  const hub = createManageRequestHub();
  const a = home(hub);
  const b = home(hub);
  b.unmount();
  b.unmount();
  hub.request("archived");
  assert.deepEqual(a.opened, ["archived"]);
});
