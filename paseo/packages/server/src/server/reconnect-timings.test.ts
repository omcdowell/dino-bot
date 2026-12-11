import { mkdirSync, readFileSync, rmSync } from "node:fs";
import path from "node:path";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { appendReconnectTimings, reconnectTimingsPath } from "./reconnect-timings.js";

const TMP = path.resolve(".test-tmp-reconnect-timings");
rmSync(TMP, { recursive: true, force: true });
afterAll(() => rmSync(TMP, { recursive: true, force: true }));

let home = "";
let n = 0;
beforeEach(() => {
  home = path.join(TMP, `home-${++n}`);
  mkdirSync(home, { recursive: true });
});

function lines(file: string): Array<Record<string, unknown>> {
  return readFileSync(file, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

describe("appendReconnectTimings", () => {
  it("appends one line per record with the time the daemon got it", async () => {
    const receivedAt = new Date("2026-12-01T10:00:00.000Z");
    await appendReconnectTimings({
      paseoHome: home,
      records: [{ id: "a", ph: { hello: 400 } }],
      receivedAt,
    });
    const written = await appendReconnectTimings({
      paseoHome: home,
      records: [{ id: "b" }, { id: "c" }],
      receivedAt,
    });
    expect(written).toBe(2);
    const file = reconnectTimingsPath(home);
    expect(file).toBe(path.join(home, "diagnostics", "reconnect-timing.jsonl"));
    expect(lines(file)).toEqual([
      { id: "a", ph: { hello: 400 }, recv: receivedAt.toISOString() },
      { id: "b", recv: receivedAt.toISOString() },
      { id: "c", recv: receivedAt.toISOString() },
    ]);
  });

  it("keeps batches whole when they are sent at the same time", async () => {
    const batches: Array<Array<{ id: string; b: number }>> = [];
    for (let b = 0; b < 10; b += 1) {
      const batch: Array<{ id: string; b: number }> = [];
      for (let i = 0; i < 20; i += 1) batch.push({ id: `${b}-${i}`, b });
      batches.push(batch);
    }
    await Promise.all(
      batches.map((records) => appendReconnectTimings({ paseoHome: home, records })),
    );
    const ids = lines(reconnectTimingsPath(home)).map((line) => line.id);
    expect(ids).toEqual(batches.flat().map((record) => record.id));
  });

  it("drops a record that is too large and keeps the rest", async () => {
    const written = await appendReconnectTimings({
      paseoHome: home,
      records: [{ id: "big", junk: "x".repeat(9_000) }, { id: "ok" }],
    });
    expect(written).toBe(1);
    expect(lines(reconnectTimingsPath(home)).map((line) => line.id)).toEqual(["ok"]);
  });

  it("moves the file to .1 once it passes the size cap", async () => {
    const file = reconnectTimingsPath(home);
    await appendReconnectTimings({
      paseoHome: home,
      records: [{ id: "old", pad: "y".repeat(200) }],
    });
    await appendReconnectTimings({ paseoHome: home, records: [{ id: "new" }], maxBytes: 100 });
    expect(lines(`${file}.1`).map((line) => line.id)).toEqual(["old"]);
    expect(lines(file).map((line) => line.id)).toEqual(["new"]);
  });
});
