import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { DataLog, type DataLogChat } from "./data-log.js";

let root: string;
let clock: number;

function lines(file: string): Record<string, unknown>[] {
  return readFileSync(file, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l) as Record<string, unknown>);
}

function makeLog(): DataLog {
  return new DataLog({ root, now: () => new Date(clock++ * 1000 + Date.UTC(2026, 11, 4)) });
}

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "data-log-"));
  mkdirSync(path.join(root, "data", "bots", "ada"), { recursive: true });
  clock = 0;
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function chat(over: Partial<DataLogChat> = {}): DataLogChat {
  return {
    id: "c1",
    provider: "claude",
    cwd: path.join(root, "data", "bots", "ada"),
    title: "Hello",
    model: "m1",
    sessionId: "s1",
    createdAt: "2026-12-04T00:00:00.000Z",
    ...over,
  };
}

describe("DataLog", () => {
  test("joins streamed reply parts into one line and writes meta", () => {
    const log = makeLog();
    const c = chat();
    log.item(c, { type: "user_message", text: "hi" });
    log.item(c, { type: "assistant_message", text: "Hel" });
    log.item(c, { type: "assistant_message", text: "lo" });
    log.item(c, { type: "tool_call", callId: "t1", name: "Read", status: "running" } as never);
    log.item(c, { type: "tool_call", callId: "t1", name: "Read", status: "completed" } as never);
    log.turn(c, "completed");

    const rows = lines(path.join(root, "data/chats/c1/log.jsonl"));
    expect(rows.map((r) => [r.seq, r.kind])).toEqual([
      [1, "user"],
      [2, "assistant"],
      [3, "tool"],
      [4, "turn"],
    ]);
    expect(rows[1]!.text).toBe("Hello");
    const meta = JSON.parse(readFileSync(path.join(root, "data/chats/c1/meta.json"), "utf8"));
    expect(meta).toMatchObject({ id: "c1", bot: "ada", engine: "claude", model: "m1" });
  });

  test("ledger lines hold what each turn added; a new session starts from zero", () => {
    const log = makeLog();
    const c = chat();
    log.turn(c, "completed", { inputTokens: 100, outputTokens: 10, totalCostUsd: 0.5 });
    log.turn(c, "completed", { inputTokens: 250, outputTokens: 30, totalCostUsd: 1.25 });
    log.turn(chat({ sessionId: "s2" }), "completed", {
      inputTokens: 40,
      outputTokens: 4,
      totalCostUsd: 0.1,
    });

    const ledger = lines(path.join(root, "data/ledger/usage-2026-12.jsonl"));
    expect(ledger.map((l) => [l.input, l.output, l.costUsd, l.role, l.bot])).toEqual([
      [100, 10, 0.5, "main", "ada"],
      [150, 20, 0.75, "main", "ada"],
      [40, 4, 0.1, "main", "ada"],
    ]);
    // The meter reads the ledger: 0.5 + 0.75 + 0.1, plus nothing unrecorded.
    expect(log.meterCost(chat({ sessionId: "s2" }), { totalCostUsd: 0.1 })).toBe(1.35);
  });

  test("the meter adds other writers' lines and the turn in progress", () => {
    const log = makeLog();
    const c = chat();
    log.turn(c, "completed", { totalCostUsd: 1 });
    appendFileSync(
      path.join(root, "data/ledger/usage-2026-12.jsonl"),
      `${JSON.stringify({ v: 1, id: "optchat:k1", chat: "c1", role: "compactor", costUsd: 0.25 })}\n`,
    );
    expect(log.meterCost(c, { totalCostUsd: 1.5 })).toBe(1.75);
    // A restored one-bot export repeats lines in usage-<month>.<bot>.jsonl: they count once.
    const month = readFileSync(path.join(root, "data/ledger/usage-2026-12.jsonl"), "utf8");
    appendFileSync(path.join(root, "data/ledger/usage-2026-12.ada.jsonl"), month);
    expect(log.meterCost(c, { totalCostUsd: 1.5 })).toBe(1.75);
  });

  test("a restart continues numbering and totals; a cut-short line is trimmed", () => {
    const c = chat();
    const first = makeLog();
    first.item(c, { type: "user_message", text: "a" });
    first.turn(c, "completed", { totalCostUsd: 2 });
    const file = path.join(root, "data/chats/c1/log.jsonl");
    appendFileSync(file, '{"v":1,"seq":99,"kind":"us');

    const second = makeLog();
    second.item(c, { type: "user_message", text: "b" });
    second.turn(c, "completed", { totalCostUsd: 3 });
    const rows = lines(file);
    expect(rows.map((r) => r.seq)).toEqual([1, 2, 3, 4]);
    const ledger = lines(path.join(root, "data/ledger/usage-2026-12.jsonl"));
    expect(ledger.map((l) => l.costUsd)).toEqual([2, 1]);
  });

  test("an unsafe chat id writes nothing and reports the error", () => {
    const errors: string[] = [];
    const log = new DataLog({ root, onError: (_e, what) => errors.push(what) });
    log.item(chat({ id: "../x" }), { type: "user_message", text: "hi" });
    expect(errors).toEqual(["chat log"]);
  });

  test("fromEnv is off without DINOBOT_HOME", () => {
    expect(DataLog.fromEnv({})).toBeNull();
    expect(DataLog.fromEnv({ DINOBOT_HOME: root })).toBeInstanceOf(DataLog);
  });
});
