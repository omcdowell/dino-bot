import assert from "node:assert/strict";
import { test } from "vitest";
import {
  dedupe,
  formatReport,
  groupRecords,
  parseRecords,
  parseSince,
  percentile,
  summarise,
} from "./reconnect-stats.mjs";

const rec = (id, trigger, transport, ph, outcome = "ok") =>
  JSON.stringify({ id, trigger, transport, outcome, at: "2026-12-01T10:00:00.000Z", ph });

test("nearest-rank median and p90", () => {
  const values = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];
  assert.equal(percentile(values, 50), 5);
  assert.equal(percentile(values, 90), 9);
  assert.equal(percentile([7], 90), 7);
  assert.equal(percentile([], 50), null);
});

test("skips bad lines, keeps the last copy of an id", () => {
  const text = [
    rec("a", "foreground", "direct-tailnet", { hello: 100 }),
    "not json",
    rec("a", "foreground", "direct-tailnet", { hello: 200 }),
    rec("b", "network", "relay", { hello: 300 }),
    "",
  ].join("\n");
  const { records, bad } = parseRecords(text);
  assert.equal(bad, 1);
  const unique = dedupe(records);
  assert.deepEqual(
    unique.map((r) => [r.id, r.ph.hello]),
    [
      ["a", 200],
      ["b", 300],
    ],
  );
});

test("phases and segments per group, split by trigger and transport", () => {
  const { records } = parseRecords(
    [
      rec("1", "foreground", "direct-tailnet", {
        attempt: 0,
        ws: 300,
        e2ee: 350,
        hello: 400,
        ui: 900,
      }),
      rec("2", "foreground", "direct-tailnet", {
        attempt: 10,
        ws: 1_210,
        e2ee: 1_260,
        hello: 1_300,
      }),
      rec("3", "drop", "relay", { dead: 0, attempt: 1_000, ws: 1_100, e2ee: 1_150, hello: 1_200 }),
      rec("4", "foreground", "direct-tailnet", { verify: 80 }, "kept"),
    ].join("\n"),
  );
  const groups = groupRecords(records);
  assert.deepEqual(
    [...groups.keys()],
    [
      "all",
      "trigger=foreground",
      "trigger=drop",
      "transport=direct-tailnet",
      "transport=relay",
      "foreground × direct-tailnet",
      "drop × relay",
    ],
  );
  const fg = summarise(groups.get("trigger=foreground"));
  assert.deepEqual(fg.outcomes, { ok: 2, kept: 1 });
  assert.deepEqual(fg.phases.hello, { n: 2, median: 400, p90: 1_300 });
  assert.deepEqual(fg.phases.ui, { n: 1, median: 900, p90: 900 });
  assert.deepEqual(fg.segments["tcp+ws"], { n: 2, median: 300, p90: 1_200 });
  assert.deepEqual(fg.segments.screen, { n: 1, median: 500, p90: 500 });
  const drop = summarise(groups.get("trigger=drop"));
  assert.deepEqual(drop.segments["dead→hello"], { n: 1, median: 1_200, p90: 1_200 });
  const text = formatReport(groups);
  assert.match(text, /== trigger=foreground: 3 records \(ok 2, kept 1\)/);
  assert.match(text, /hello\s+400 \/ 1300 \(n=2\)/);
});

test("--since takes minutes, hours and days", () => {
  const now = Date.UTC(2026, 11, 8);
  assert.equal(parseSince("7d", now), Date.UTC(2026, 11, 1));
  assert.equal(parseSince("12h", now), now - 12 * 3_600_000);
  assert.throws(() => parseSince("week", now));
});
