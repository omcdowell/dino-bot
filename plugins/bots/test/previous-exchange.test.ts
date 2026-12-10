// The previous exchange every engine's turn carries (engine/turn-context.ts), from the memory's log: pi-optchat previous-exchange.ts.
import { strict as assert } from "node:assert";
import { describe, it } from "node:test";
import { previousExchange, previousExchangeText } from "../server/engine/turn-context";

const u = (text: string) => ({ kind: "user", text });
const t = (text: string) => ({ kind: "talk", text });
const tool = { kind: "tool", text: 'run_command {"c":"ls"}' };
const echo = { kind: "echo", text: "run_command: a b" };

describe("previousExchange", () => {
  it("the last turn's request and final answer, not the turn before, its commentary or tools", () => {
    const log = [u("old"), t("old answer"), u("new ask"), t("looking"), tool, echo, t("  the answer  ")];
    assert.deepEqual(previousExchange(log, 16000), { requests: ["new ask"], answer: "the answer" });
  });
  it("every request of the turn: a message logged unanswered before it and a dm, in order", () => {
    const dm = "[dm 2026-12-04T01:00:00Z from bob to kit kind=ask hop=1 re=- expects-reply] check the build";
    const log = [u("old"), t("old answer"), u("cut off by a restart"), u(dm), t("done")];
    assert.deepEqual(previousExchange(log, 16000)?.requests, ["cut off by a restart", dm]);
  });
  it("room talk handed over after the answer is skipped (it is in the view), and is never a request", () => {
    const room = "[room team block b1 msgs 1-3]\nalice: hi";
    const log = [t("old answer"), u("ask"), u(room), t("answer"), u(room)];
    assert.deepEqual(previousExchange(log, 16000), { requests: ["ask"], answer: "answer" });
  });
  it("none: ended on a tool, unanswered, no request, over the limit, empty log", () => {
    assert.equal(previousExchange([u("ask"), tool, echo], 16000), null);
    assert.equal(previousExchange([t("a"), u("ask")], 16000), null);
    assert.equal(previousExchange([t("hello")], 16000), null);
    assert.equal(previousExchange([u("ask"), t("é".repeat(60))], 120), null, "bytes, not characters");
    assert.ok(previousExchange([u("ask"), t("é".repeat(58))], 120));
    assert.equal(previousExchange([], 16000), null);
  });
  it("reply blocks in a row with nothing between them are one answer; a failed run's echo after them ends it unanswered", () => {
    assert.deepEqual(previousExchange([u("ask"), t("one"), t("two")], 16000), { requests: ["ask"], answer: "one\n\ntwo" });
    assert.equal(previousExchange([u("ask"), t("partial"), { kind: "echo", text: "Agent error: overloaded" }], 16000), null);
  });
  it("off: a limit of 0", () => {
    assert.equal(previousExchange([u("ask"), t("a")], 0), null);
  });
  it("as text: the requests, then the answer, tagged", () => {
    assert.equal(previousExchangeText({ requests: ["a", "b"], answer: "c" }), "<previous_exchange>\n<request>\na\n</request>\n<request>\nb\n</request>\n<answer>\nc\n</answer>\n</previous_exchange>");
  });
});
