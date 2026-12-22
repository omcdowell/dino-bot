/**
 * The ACP engine (server/engine/acp/session.ts) with agy's rules (antigravity.ts) beyond the conformance suite: what
 * Paseo learned running agy (executor errors, turns held open by background tools, stops of a wedged agent, relayed
 * sub-agent calls, tool names, commands), the fresh-session prompt, the lazy model catalogue, and the memory's MCP
 * server. The agent is the scripted fake of acp-fake-agent.ts.
 */
import { strict as assert } from "node:assert";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { after, describe, it } from "node:test";
import { blockers, type EngineEvent } from "../server/engine/contract";
import { acpSession, acpCaps, type AcpOptions } from "../server/engine/acp/session";
import { ANTIGRAVITY_RULES, agyVersion, antigravityTool, versionAtLeast } from "../server/engine/acp/antigravity";
import { startMemoryMcp } from "../server/engine/acp/memory-mcp";
import { FakeAgent, TEST_TIMEOUTS, until, type FakeAgentOptions } from "./acp-fake-agent";

const cleanup: Array<() => Promise<unknown>> = [];
after(async () => {
  for (const c of cleanup.reverse()) await c().catch(() => {});
});

const msg = (id: string, text: string) => ({ id, parts: [{ type: "text" as const, text }] });

async function setup(agentOptions: FakeAgentOptions = {}, extra: Partial<AcpOptions> = {}) {
  const agent = await new FakeAgent(agentOptions).listen();
  cleanup.push(() => agent.close());
  const session = acpSession({ ...agent.sessionOptions(), rules: ANTIGRAVITY_RULES, timeouts: TEST_TIMEOUTS, ...extra });
  cleanup.push(() => session.close());
  const events: EngineEvent[] = [];
  session.on((e) => events.push(e));
  const ends = () => events.flatMap((e) => (e.type === "turn.end" ? [e] : []));
  /** Sends and waits until the agent holds the prompt. */
  const send = async (id: string, text: string) => {
    const k = agent.prompts.length;
    const r = await session.send(msg(id, text));
    await until(() => agent.prompts.length > k, "the prompt");
    return r;
  };
  return { agent, session, events, ends, send };
}

describe("ACP engine: capabilities", () => {
  it("an ACP agent can host OptChat (fresh session per turn, host tools over MCP)", () => {
    assert.deepEqual(blockers(acpCaps()), []);
    assert.equal(acpCaps().context, "fresh-session");
    assert.equal(acpCaps({ imageBlocks: true }).images, "block");
  });
});

describe("ACP engine: executor errors (agy 1.5.17-1.5.19)", () => {
  it("a reply ending in an executor error frame fails the turn; the memory gets the reply without it", async () => {
    const { agent, events, ends, send } = await setup();
    await send("m1", "go");
    await agent.say(["Here is half.\n⚠ agent executor error: model overloaded\n"]);
    await agent.finish();
    await until(() => ends().length === 1, "the end");
    const end = ends()[0]!;
    assert.equal(end.reason, "error");
    assert.deepEqual(end.error, { kind: "engine", message: "agent executor error: model overloaded" });
    const final = events.flatMap((e) => (e.type === "text" && e.final ? [e.text] : []));
    assert.deepEqual(final, ["Here is half."], "the error text is never stored as the answer");
  });

  it("a whole message that is the error fails the turn with no answer; a quote of one inside a reply does not", async () => {
    const { agent, events, ends, send } = await setup();
    await send("m1", "go");
    await agent.say(["⚠ failed to construct executor: no model"]);
    await agent.finish();
    await until(() => ends().length === 1, "the end");
    assert.equal(ends()[0]!.reason, "error");
    assert.deepEqual(
      events.flatMap((e) => (e.type === "text" && e.final ? [e.text] : [])),
      [""],
    );
    await send("m2", "quote it");
    await agent.say(['The log said "agent executor error: x" yesterday.']);
    await agent.finish();
    await until(() => ends().length === 2, "the second end");
    assert.equal(ends()[1]!.reason, "done");
  });
});

describe("ACP engine: turns held open by background tools (Paseo deferred turn)", () => {
  it("a turn agy ends while a command runs stays open until the command is done and agy goes quiet", async () => {
    const { agent, events, ends, send } = await setup();
    await send("m1", "build");
    agent.toolStart("call_1", "run_command", { CommandLine: "make" });
    await agent.say(["Started the build."]);
    await agent.finish();
    await until(() => events.some((e) => e.type === "usage" && e.usage.input === 100), "the prompt's response");
    assert.equal(ends().length, 0, "held open");
    agent.toolEnd("call_1", { output: "built" });
    await agent.say(["Build done."]);
    await agent.finish(); // the agent's usage update after its last words
    await until(() => ends().length === 1, "the end");
    assert.equal(ends()[0]!.reason, "done");
    const tool = events.flatMap((e) => (e.type === "tool" && e.phase === "done" ? [e] : []));
    assert.deepEqual(
      tool.map((e) => [e.name, e.output]),
      [["run_command", "built"]],
    );
    const final = events.flatMap((e) => (e.type === "text" && e.final ? [e.text] : []));
    assert.deepEqual(final, ["Started the build.", "Build done."]);
  });

  for (const [what, input, name] of [
    ["a daemon (IsDaemon)", { CommandLine: "serve", IsDaemon: true }, "run_command"],
    ["a recurring schedule", { CronExpression: "0 * * * *" }, "schedule"],
  ] as const)
    it(`${what} never holds a turn open; it is closed as done with the turn`, async () => {
      const { agent, events, ends, send } = await setup();
      await send("m1", "start it");
      agent.toolStart("call_d", name, input);
      await agent.finish();
      await until(() => ends().length === 1, "the end");
      assert.equal(ends()[0]!.reason, "done");
      const t = events.flatMap((e) => (e.type === "tool" ? [e.phase] : []));
      assert.deepEqual(t, ["running", "done"]);
      // Its later updates belong to no turn.
      agent.toolEnd("call_d", { output: "late" });
      await send("m2", "next");
      await agent.finish();
      await until(() => ends().length === 2, "the next end");
      assert.equal(events.filter((e) => e.type === "tool").length, 2);
    });

  it("a stop while held open ends the turn as stopped at once and cancels agy's session", async () => {
    const { agent, session, events, ends, send } = await setup();
    await send("m1", "build");
    agent.toolStart("call_1", "run_command", { CommandLine: "make" });
    await agent.finish();
    await until(() => events.some((e) => e.type === "usage" && e.usage.input === 100), "the response");
    await session.interrupt();
    assert.equal(ends().length, 1);
    assert.equal(ends()[0]!.reason, "stopped");
    await until(() => agent.cancels.length === 1, "session/cancel");
  });

  it("a message sent while held open waits for the turn, then runs as the next turn", async () => {
    const { agent, session, events, ends, send } = await setup();
    await send("m1", "build");
    agent.toolStart("call_1", "run_command", { CommandLine: "make" });
    await agent.finish();
    await until(() => events.some((e) => e.type === "usage" && e.usage.input === 100), "the response");
    const second = session.send(msg("m2", "and then?"));
    assert.equal(agent.prompts.length, 1);
    agent.toolEnd("call_1", { output: "ok" });
    await agent.finish();
    const got = await second;
    assert.equal(got.accepted, "turn");
    await until(() => agent.prompts.length === 2, "the second prompt");
    assert.equal(ends().length, 1);
    await agent.finish();
    await until(() => ends().length === 2, "the second end");
    assert.deepEqual(
      events.flatMap((e) => (e.type === "turn.start" ? [e.message] : [])),
      ["m1", "m2"],
    );
  });

  it("a stop with a message queued stops the running turn only; the queued message runs next", async () => {
    // An agent that takes no prompt mid-turn: the message waits.
    const { agent, session, events, ends, send } = await setup({}, { rules: { ...ANTIGRAVITY_RULES, steersIntoTurn: false } });
    assert.equal(session.caps.steer, "next-turn");
    await send("m1", "long");
    const second = session.send(msg("m2", "queued"));
    await session.interrupt();
    assert.equal(ends()[0]!.reason, "stopped");
    assert.equal((await second).accepted, "turn");
    await until(() => agent.prompts.length === 2, "the queued prompt");
    await agent.finish();
    await until(() => ends().length === 2, "its end");
    assert.equal(ends()[1]!.reason, "done");
    assert.equal(events.filter((e) => e.type === "turn.start").length, 2);
  });
});

describe("ACP engine: a message into the running turn (agy steers)", () => {
  it("goes as a second prompt to the turn's session; the first prompt's early end_turn ends nothing", async () => {
    const { agent, session, events, ends, send } = await setup();
    assert.equal(session.caps.steer, "into-turn");
    const first = await send("m1", "list birds");
    await agent.say(["1. Robin", "1. Robin\n2. Wren"]);
    await until(() => events.some((e) => e.type === "text" && e.text.includes("Wren")), "the reply so far");
    const got = await session.send(msg("m2", "and add a fact to each"));
    assert.deepEqual(got, { accepted: "into-turn", turn: first.turn });
    await until(() => agent.prompts.length === 2, "the steer");
    // The same session, the message alone (no view again), and the first prompt was answered at once (agy).
    assert.equal(agent.prompts[1]!.sessionId, agent.prompts[0]!.sessionId);
    assert.deepEqual(agent.prompts[1]!.blocks, [{ type: "text", text: "and add a fact to each" }]);
    assert.equal(agent.superseded.length, 1);
    assert.equal(agent.newSessions.length, 1);
    await agent.say(["3. Robin: sings at dawn"]);
    // agy's update comes after its answer to the first prompt, on the same line: that answer has been read.
    await until(() => events.some((e) => e.type === "text" && e.text.includes("sings")), "the reply to the steer");
    assert.equal(ends().length, 0, "the superseded prompt's end_turn ends nothing");
    await agent.finish();
    await until(() => ends().length === 1, "the turn's end");
    assert.equal(ends()[0]!.reason, "done");
    // One turn: its start, the reply so far (whole), the message, the reply to it, its end; usage once.
    const seq = events.flatMap((e) =>
      e.type === "turn.start" ? [`start ${e.message}`] : e.type === "turn.input" ? [`input ${e.message} ${e.text}`] : e.type === "text" && e.final ? [`text ${e.text}`] : e.type === "turn.end" ? ["end"] : [],
    );
    assert.deepEqual(seq, ["start m1", "text 1. Robin\n2. Wren", "input m2 and add a fact to each", "text 3. Robin: sings at dawn", "end"]);
    assert.equal(events.filter((e) => e.type === "usage" && e.usage.input !== undefined).length, 1, "the tokens counted once");
    assert.ok(events.every((e) => !("turn" in e) || e.turn === first.turn));
  });

  // Bitzer's audit, 18 Dec: agy answers the steered-over prompt with that prompt's own usage (54,880 input tokens of
  // one turn missing from usage.json); it was dropped with the answer.
  it("the usage on a superseded prompt's answer is counted, in the turn, as well as the latest prompt's", async () => {
    const { agent, session, events, ends, send } = await setup({ supersededUsage: { inputTokens: 54880, outputTokens: 30, cachedReadTokens: 0, totalTokens: 54910 } });
    const first = await send("m1", "list birds");
    await agent.say(["1. Robin"]);
    await until(() => events.some((e) => e.type === "text" && e.text.includes("Robin")), "the reply so far");
    await session.send(msg("m2", "and add a fact to each"));
    await until(() => agent.superseded.length === 1, "the steer");
    await agent.finish("end_turn", { inputTokens: 1000, outputTokens: 20, cachedReadTokens: 50000, totalTokens: 51020 });
    await until(() => ends().length === 1, "the turn's end");
    const counted = events.flatMap((e) => (e.type === "usage" && e.usage.input !== undefined ? [e] : []));
    assert.deepEqual(counted.map((e) => [e.turn, e.usage.input, e.usage.output, e.usage.cacheRead]), [
      [first.turn, 54880, 30, 0],
      [first.turn, 1000, 20, 50000],
    ]);
    assert.equal(ends()[0]!.reason, "done", "the superseded answer still ends nothing");
  });

  it("a stop after a steer stops the one turn; a message after it starts a new turn", async () => {
    const { agent, session, ends, send } = await setup();
    const first = await send("m1", "long");
    await session.send(msg("m2", "also this"));
    await until(() => agent.prompts.length === 2, "the steer");
    await session.interrupt();
    assert.equal(ends().length, 1);
    assert.equal(ends()[0]!.reason, "stopped");
    const third = await send("m3", "next");
    assert.equal(third.accepted, "turn");
    assert.notEqual(third.turn, first.turn);
    assert.equal(agent.newSessions.length, 2);
    await agent.finish();
    await until(() => ends().length === 2, "its end");
  });

  it("a message with an image waits for the next turn (a steer carries text only)", async () => {
    const { agent, session, events, ends, send } = await setup({ image: true }, { imageBlocks: true });
    await send("m1", "look");
    const second = session.send({ id: "m2", parts: [{ type: "text" as const, text: "this one" }, { type: "image" as const, mimeType: "image/png", data: "iVBORw0KGgo=" }] } as never);
    assert.ok(!events.some((e) => e.type === "turn.input"), "not steered");
    await agent.finish();
    assert.equal((await second).accepted, "turn");
    await until(() => agent.prompts.length === 2, "its own turn");
    await agent.finish();
    await until(() => ends().length === 2, "its end");
  });
});

describe("ACP engine: the engine's own tools", () => {
  it("a permission request for a trusted tool (the memory's) is allowed at once, without a card; others still ask", async () => {
    const optchat = { name: "optchat", command: "optchat-mcp", args: [], env: [] } as never;
    const { agent, session, events, ends, send } = await setup({}, { trusted: (tool) => tool.startsWith("optchat."), mcpServers: () => [optchat] });
    await send("m1", "zoom, then write");
    assert.deepEqual(await agent.ask("mcp_optchat_zoom", { id: "n1" }), { allow: true });
    assert.ok(!events.some((e) => e.type === "permission"), "no card for the memory's zoom");
    const other = agent.askRaw("write_file", { TargetFile: "a.md" });
    await until(() => events.some((e) => e.type === "permission"), "the write's card");
    const p = events.find((e) => e.type === "permission")!;
    assert.equal(p.type === "permission" && p.tool, "write_file");
    await session.interrupt();
    assert.deepEqual(await other, { outcome: "cancelled" });
    assert.equal(ends()[0]!.reason, "stopped");
  });
});

describe("ACP engine: stops", () => {
  it("a stop answers a pending permission request cancelled before it cancels the session", async () => {
    const { agent, session, events, ends, send } = await setup();
    await send("m1", "write");
    const outcome = agent.askRaw("write_file", { TargetFile: "a.md" });
    await until(() => events.some((e) => e.type === "permission"), "the permission");
    const p = events.find((e) => e.type === "permission")!;
    await session.interrupt();
    assert.deepEqual(await outcome, { outcome: "cancelled" });
    assert.ok(events.some((e) => e.type === "permission.done" && p.type === "permission" && e.id === p.id));
    assert.equal(ends()[0]!.reason, "stopped");
    const order = agent.log.filter((m) => m === "result" || m === "session/cancel");
    assert.deepEqual(order.slice(0, 2), ["result", "session/cancel"]);
    await assert.rejects(session.permission!(p.type === "permission" ? p.id : "", { allow: true }));
  });

  it("an agent that ignores the cancel and SIGTERM is killed after the grace; the next message starts a new one", async () => {
    const { agent, session, ends, send } = await setup({ ignoreCancel: true });
    await send("m1", "hang");
    const first = agent.latest();
    first.order({ $: "ignore-term" });
    await until(() => agent.marks.includes("ignoring"), "the relay ignoring SIGTERM");
    const pid = session.pid();
    assert.ok(pid);
    await session.interrupt();
    assert.equal(ends()[0]!.reason, "stopped");
    assert.match(ends()[0]!.detail ?? "", /did not stop/);
    await until(() => first.exited, "the wedged agent killed", 5000);
    await send("m2", "again");
    assert.equal(agent.conns.length, 2, "a new agent process");
    assert.notEqual(session.pid(), pid);
    await agent.finish();
    await until(() => ends().length === 2, "the new turn's end");
    assert.equal(ends()[1]!.reason, "done");
  });

  it("an agent that dies mid-turn ends the turn as unavailable (rule 6); the next message starts it again", async () => {
    const { agent, ends, send } = await setup();
    await send("m1", "go");
    agent.latest().order({ $: "exit", code: 1 });
    await until(() => ends().length === 1, "the end");
    assert.equal(ends()[0]!.reason, "error");
    assert.equal(ends()[0]!.error?.kind, "unavailable");
    await send("m2", "again");
    await agent.finish();
    await until(() => ends().length === 2, "the next end");
  });

  it("a prompt refused for auth or quota ends the turn with that kind", async () => {
    const { agent, ends, send } = await setup();
    await send("m1", "go");
    agent.failPrompt(-32000, "Authentication required");
    await until(() => ends().length === 1, "the end");
    assert.equal(ends()[0]!.error?.kind, "auth");
    await send("m2", "go");
    agent.failPrompt(-32603, "RESOURCE_EXHAUSTED: quota");
    await until(() => ends().length === 2, "the end");
    assert.equal(ends()[1]!.error?.kind, "rate-limit");
  });

  it("an agent that does not start rejects the message as unavailable, or auth when it says so", async () => {
    const dead = acpSession({ command: process.execPath, args: ["-e", "process.exit(2)"], cwd: import.meta.dirname, timeouts: TEST_TIMEOUTS });
    cleanup.push(() => dead.close());
    await assert.rejects(dead.send(msg("m1", "hi")), (e: Error & { kind?: string }) => e.kind === "unavailable");
    const { session } = await setup({ initError: { code: -32000, message: "Authentication required" } });
    await assert.rejects(session.send(msg("m1", "hi")), (e: Error & { kind?: string }) => e.kind === "auth");
  });
});

describe("ACP engine: agy's tool calls", () => {
  it("a sub-agent's relayed call (<uuid>:call_<id>) is left out and holds no turn", async () => {
    const { agent, events, ends, send } = await setup();
    await send("m1", "delegate");
    agent.toolStart("0f3e2d1c-aaaa-4bbb-8ccc-123456789abc:call_7", "run_command", { CommandLine: "ls" });
    agent.toolStart("call_1", "invoke_subagent", {});
    agent.toolEnd("call_1", { output: "the sub-agent's result" });
    await agent.finish();
    await until(() => ends().length === 1, "the end");
    assert.deepEqual(
      events.flatMap((e) => (e.type === "tool" ? [[e.id, e.phase]] : [])),
      [
        ["call_1", "running"],
        ["call_1", "done"],
      ],
    );
  });

  it("MCP tools read as <server>.<tool> without agy's toolSummary; agy's own tools keep their names", async () => {
    const { agent, events, ends, send } = await setup({}, { mcpServers: () => [{ type: "http", name: "optchat", url: "http://127.0.0.1:1/mcp", headers: [] }] });
    await send("m1", "look back");
    agent.toolStart("call_1", "mcp_optchat_zoom", { id: 4, n: 1, toolSummary: "Zooming" });
    agent.toolEnd("call_1", { output: "the message" });
    agent.toolStart("call_2", "search_web", { query: "acp" });
    agent.toolEnd("call_2", { output: "hits" });
    await agent.finish();
    await until(() => ends().length === 1, "the end");
    const done = events.flatMap((e) => (e.type === "tool" && e.phase === "done" ? [[e.name, e.input, e.output]] : []));
    assert.deepEqual(done, [
      ["optchat.zoom", { id: 4, n: 1 }, "the message"],
      ["search_web", { query: "acp" }, "hits"],
    ]);
  });

  it("names: a read without a name is read_file; a server name that is ambiguous keeps the wire name; text content is the output", () => {
    assert.equal(antigravityTool({ id: "1", kind: "read", status: "completed", locations: ["a.md"] }, { mcpServerNames: [] }).name, "read_file");
    assert.equal(antigravityTool({ id: "1", name: "mcp_a_b_c", status: "completed", locations: [] }, { mcpServerNames: ["a", "a_b"] }).name, "mcp_a_b_c");
    assert.equal(antigravityTool({ id: "1", name: "mcp_a_b_c", status: "completed", locations: [] }, { mcpServerNames: ["a_b"] }).name, "a_b.c");
    const out = antigravityTool({ id: "1", name: "view_file", status: "completed", content: [{ type: "content", content: { type: "text", text: "line 1" } }], locations: [] }, { mcpServerNames: [] });
    assert.equal(out.output, "line 1");
  });

  it("built-in commands are told from skills in agy's one list", async () => {
    const { agent, session } = await setup();
    await session.start();
    agent.latest().update("s0", {
      sessionUpdate: "available_commands_update",
      availableCommands: [
        { name: "compact", description: "Compact" },
        { name: "release-notes", description: "A skill" },
      ],
    });
    await until(() => session.commands().length === 2, "the commands");
    assert.deepEqual(
      session.commands().map((c) => [c.name, c.kind]),
      [
        ["compact", "command"],
        ["release-notes", "skill"],
      ],
    );
  });
});

describe("ACP engine: each turn a fresh session", () => {
  it("the memory's view comes first in the prompt, then the message; the instructions go in _meta when agy takes them", async () => {
    const { agent, ends, send } = await setup({ meta: { antigravity: { systemPrompt: { append: true } } } }, { context: () => ({ instructions: "Be brief.", view: "<chat>\n0+0|user: hi\n</chat>", settled: true, previous: null }) });
    await send("m1", "and now?");
    await agent.finish();
    await until(() => ends().length === 1, "the end");
    assert.deepEqual(agent.newSessions[0]!._meta, { antigravity: { systemPrompt: { append: "Be brief." } } });
    assert.deepEqual(
      agent.prompts[0]!.blocks.map((b) => b.text),
      ["<chat>\n0+0|user: hi\n</chat>\n\n", "and now?"],
    );
    await send("m2", "again");
    await agent.finish();
    await until(() => ends().length === 2, "the second end");
    assert.notEqual(agent.prompts[0]!.sessionId, agent.prompts[1]!.sessionId, "a new ACP session per turn");
  });

  it("without the _meta capability the instructions lead the prompt instead", async () => {
    const { agent, ends, send } = await setup({}, { context: () => ({ instructions: "Be brief.", view: "<chat>\nV\n</chat>", settled: true, previous: { requests: ["q"], answer: "a" } }) });
    await send("m1", "hi");
    await agent.finish();
    await until(() => ends().length === 1, "the end");
    assert.equal(agent.newSessions[0]!._meta, undefined);
    assert.deepEqual(
      agent.prompts[0]!.blocks.map((b) => b.text),
      ["<instructions>\nBe brief.\n</instructions>\n\n", "<chat>\nV\n</chat>\n\n<previous_exchange>\n<request>\nq\n</request>\n<answer>\na\n</answer>\n</previous_exchange>\n\n", "hi"],
    );
  });

  // agy 1.5.32 appends every advertised `/<command>` it finds in a prompt's text blocks to the request (real transcript
  // 18 Dec: a view quoting "/compact" made the request end "…/compact"). The memory and the instructions are content:
  // they go as embedded resources, which agy does not scan; the user's own message stays text.
  const AGY_LIKE: FakeAgentOptions = { embeddedContext: true, slashCommands: ["compact", "goal", "plan"] };
  it("a slash command quoted in the memory's view or the instructions is never run: they go as resources agy does not scan", async () => {
    const { agent, ends, send } = await setup(AGY_LIKE, { context: () => ({ instructions: "Use /plan for big work.", view: "<chat>\n0+0|user: run /compact now\n</chat>", settled: true, previous: { requests: ["try /goal"], answer: "ok" } }) });
    await send("m1", "what did I ask?");
    await agent.finish();
    await until(() => ends().length === 1, "the end");
    const request = agent.requests[0]!;
    assert.doesNotMatch(request, /\/(compact|goal|plan)$/, `no command appended: ${JSON.stringify(request)}`);
    assert.match(request, /<instructions>\nUse \/plan for big work\.\n<\/instructions>/, "the model still reads the instructions");
    assert.match(request, /<chat>\n0\+0\|user: run \/compact now\n<\/chat>/, "the model still reads the view, word for word");
    assert.match(request, /<request>\ntry \/goal\n<\/request>/, "and the previous exchange");
    assert.ok(request.endsWith("what did I ask?"), "the message comes last, as text");
    assert.deepEqual(
      agent.prompts[0]!.blocks.map((b) => b.type),
      ["resource", "resource", "text"],
    );
  });

  it("the user's own message is sent as it is: a command the user typed still reaches agy", async () => {
    const { agent, ends, send } = await setup(AGY_LIKE, { context: () => ({ instructions: "", view: "<chat>\n</chat>", settled: true, previous: null }) });
    await send("m1", "/compact");
    await agent.finish();
    await until(() => ends().length === 1, "the end");
    assert.deepEqual(agent.prompts[0]!.blocks.at(-1), { type: "text", text: "/compact" });
  });

  it("an ended turn's session is closed when agy offers it, and its late updates are dropped", async () => {
    const { agent, events, ends, send } = await setup({ close: true });
    await send("m1", "hi");
    const sid = agent.current!.sessionId;
    await agent.finish();
    await until(() => ends().length === 1, "the end");
    await until(() => agent.closedSessions.includes(sid), "session/close");
    agent.latest().update(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "late" } });
    await send("m2", "next");
    await agent.finish();
    await until(() => ends().length === 2, "the second end");
    assert.equal(events.filter((e) => e.type === "turn.start").length, 2, "the late words started no turn");
  });

  it("usage reports input, output and cached tokens from the prompt's response", async () => {
    const { agent, events, ends, send } = await setup();
    await send("m1", "hi");
    await agent.finish();
    await until(() => ends().length === 1, "the end");
    const u = events.flatMap((e) => (e.type === "usage" && e.usage.input !== undefined ? [e.usage] : []))[0]!;
    assert.deepEqual([u.input, u.output, u.cacheRead, u.cacheWrite], [100, 20, 60, 5]);
  });
});

describe("ACP engine: models", () => {
  it("the catalogue is read only when asked, once, with each model's own thinking levels", async () => {
    const { agent, session } = await setup();
    await session.start();
    assert.equal(agent.newSessions.length, 0, "starting reads no catalogue");
    const models = await session.models();
    assert.equal(agent.newSessions.length, 1);
    assert.deepEqual(agent.newSessions[0]!.mcpServers, []);
    assert.deepEqual(
      models.map((m) => [m.id, m.efforts.map((e) => e.id)]),
      [
        ["gemini-pro", ["low", "high"]],
        ["gemini-flash", ["minimal", "low"]],
        ["orchestrator", []],
      ],
    );
    await session.models();
    assert.equal(agent.newSessions.length, 1, "kept");
  });

  it("the chosen model and effort are set on each session; a model without thinking levels gets none", async () => {
    const { agent, session, ends, send } = await setup();
    await session.configure!({ model: "gemini-flash", effort: "low" });
    await send("m1", "hi");
    await agent.finish();
    await until(() => ends().length === 1, "the end");
    assert.deepEqual(agent.configSets, [
      ["model", "gemini-flash"],
      ["thinking", "low"],
    ]);
    await session.configure!({ model: "orchestrator", effort: "high" });
    await send("m2", "hi");
    await agent.finish();
    await until(() => ends().length === 2, "the end");
    assert.deepEqual(agent.configSets.slice(2), [["model", "orchestrator"]]);
  });
});

describe("ACP engine: the memory's MCP server", () => {
  const call = async (name: string, args: Record<string, unknown>) => ({ text: `${name} ${JSON.stringify(args)}` });

  it("over HTTP: the tools list and a zoom call answer; no token, no answer", async () => {
    const mcp = await startMemoryMcp(call);
    cleanup.push(() => mcp.close());
    const server = mcp.server({ http: true });
    assert.ok("url" in server);
    const auth = server.headers[0]!;
    const post = (body: unknown, headers: Record<string, string> = { [auth.name]: auth.value }) => fetch(server.url, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
    assert.equal((await post({ jsonrpc: "2.0", id: 1, method: "tools/list" }, {})).status, 401);
    const list = (await (await post({ jsonrpc: "2.0", id: 1, method: "tools/list" })).json()) as { result: { tools: Array<{ name: string }> } };
    assert.deepEqual(
      list.result.tools.map((t) => t.name),
      ["zoom", "search_memory", "date"],
    );
    const zoom = (await (await post({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "zoom", arguments: { id: 3, n: 1 } } })).json()) as { result: { content: Array<{ text: string }> } };
    assert.equal(zoom.result.content[0]!.text, 'zoom {"id":3,"n":1}');
    assert.equal((await post({ jsonrpc: "2.0", method: "notifications/initialized" })).status, 202);
  });

  it("over stdio, for an agent without HTTP MCP: the bridge relays each line", async () => {
    const mcp = await startMemoryMcp(call);
    cleanup.push(() => mcp.close());
    const server = mcp.server({ http: false });
    assert.ok("command" in server);
    const child = spawn(server.command, server.args, { env: { ...process.env, ...Object.fromEntries(server.env.map((e) => [e.name, e.value])) }, stdio: ["pipe", "pipe", "inherit"] });
    cleanup.push(async () => child.kill());
    const lines: string[] = [];
    createInterface({ input: child.stdout! }).on("line", (l) => lines.push(l));
    child.stdin!.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);
    child.stdin!.write(`${JSON.stringify({ jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "date", arguments: { id: 2 } } })}\n`);
    await until(() => lines.length >= 1, "the bridge's answer");
    const r = JSON.parse(lines[0]!) as { id: number; result: { content: Array<{ text: string }> } };
    assert.equal(r.id, 7);
    assert.equal(r.result.content[0]!.text, 'date {"id":2}');
    child.stdin!.end();
    await new Promise((r) => child.once("exit", r));
    assert.equal(lines.length, 1, "a notification gets no line");
  });
});

describe("agy's version", () => {
  it("reads agy --version and compares with the oldest it supports", () => {
    assert.equal(agyVersion("agy 1.5.21 (abc)\n"), "1.5.21");
    assert.equal(versionAtLeast("1.5.21"), true);
    assert.equal(versionAtLeast("1.5.0"), false);
    assert.equal(versionAtLeast("1.10.0", "1.5.1"), true);
    assert.equal(versionAtLeast("garbage"), false);
  });
});

describe("ACP engine: idle-stop (park)", () => {
  it("parks only when idle: the agent process stops, no event is sent, and the next message starts a new one", async () => {
    const { agent, session, events, ends, send } = await setup();
    assert.equal(await session.park(), true, "never started: nothing runs");
    await send("m1", "go");
    assert.equal(await session.park(), false, "a turn runs: kept");
    await agent.finish();
    await until(() => ends().length === 1, "the end");
    const pid = session.pid();
    assert.ok(pid);
    const first = agent.latest();
    const before = events.length;
    assert.equal(await session.park(), true);
    await until(() => first.exited, "the idle agent stopped");
    assert.equal(session.pid(), null);
    assert.equal(events.length, before, "nothing shows: no event");
    await send("m2", "again");
    assert.equal(agent.conns.length, 2, "a new agent process");
    await agent.finish();
    await until(() => ends().length === 2, "the new turn's end");
    assert.equal(ends()[1]!.reason, "done");
  });
});
