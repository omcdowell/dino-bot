// A stand-in for `claude`, `agy acp` and `codex app-server` as real processes (plugin-reload.test.ts): enough of each
// protocol to start and take a message. Usage: node stub-engine.mjs <claude|agy|codex> <dir> [the engine's arguments].
// <dir>/spawns.jsonl gets a line per start, <dir>/taken.jsonl one per message taken, and <dir>/mode.json (read at the
// start) changes the behaviour:
//   stubborn: ignores the end of its input and SIGTERM.   mute: never answers its first request.
//   child: starts a command of its own (as a background Bash command), logged as `child`.
import { spawn } from "node:child_process";
import { appendFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";

const [kind, dir, ...args] = process.argv.slice(2);
if (args[0] === "--version") {
  console.log("9.9.9");
  process.exit(0);
}
if (kind === "agy" && args[0] === "models") {
  console.log("gemini-flash\tGemini Flash");
  process.exit(0);
}
let mode = {};
try {
  mode = JSON.parse(readFileSync(join(dir, "mode.json"), "utf8"));
} catch {}
const child = mode.child ? spawn("sleep", ["300"], { stdio: "ignore", detached: true }) : null;
if (mode.stubborn) {
  process.on("SIGTERM", () => {});
  setInterval(() => {}, 1000);
}
const resume = args.join(" ").match(/--resume[= ](\S+)/)?.[1] ?? null;
appendFileSync(join(dir, "spawns.jsonl"), JSON.stringify({ kind, pid: process.pid, child: child?.pid ?? null, resume }) + "\n");

const out = (m) => process.stdout.write(JSON.stringify(m) + "\n");
const lines = createInterface({ input: process.stdin });
lines.on("close", () => {
  if (!mode.stubborn) process.exit(0);
});
const sessionId = resume ?? "11111111-2222-4333-8444-555555555555";
lines.on("line", (line) => {
  if (!line.trim()) return;
  const m = JSON.parse(line);
  if (mode.mute) return;
  if (kind === "claude") {
    if (m.type === "control_request") {
      out({ type: "control_response", response: { subtype: "success", request_id: m.request_id, response: { commands: [], agents: [], models: [], account: {}, output_style: "default", available_output_styles: [] } } });
      return;
    }
    if (m.type !== "user") return;
    appendFileSync(join(dir, "taken.jsonl"), JSON.stringify({ kind, pid: process.pid, text: JSON.stringify(m.message.content) }) + "\n");
    out({ type: "system", subtype: "init", session_id: sessionId, uuid: "i", tools: [], mcp_servers: [] });
    out({ type: "command_lifecycle", command_uuid: m.uuid, state: "started", session_id: sessionId, uuid: "l" });
    out({ type: "system", subtype: "session_state_changed", state: "running", session_id: sessionId, uuid: "s" });
    return; // the turn stays open (a tool that runs)
  }
  if (m.id === undefined || !m.method) return;
  const reply = (result) => out({ jsonrpc: "2.0", id: m.id, result });
  if (m.method === "initialize") return reply({ protocolVersion: 1, agentCapabilities: {} });
  if (m.method === "model/list") return reply({ data: [{ id: "gpt-t", model: "gpt-t", displayName: "T", hidden: false, isDefault: true, supportedReasoningEfforts: [] }], nextCursor: null });
  if (m.method === "session/new") return reply({ sessionId: "s1", configOptions: [] });
  if (m.method === "thread/start" || m.method === "thread/resume") return reply({ thread: { id: "t1" } });
  if (m.method === "session/prompt" || m.method === "turn/start") appendFileSync(join(dir, "taken.jsonl"), JSON.stringify({ kind, pid: process.pid, text: line }) + "\n");
  if (m.method === "session/prompt") return; // the turn stays open
  if (m.method === "turn/start") {
    reply({ turn: { id: "u1", status: "inProgress" } });
    return out({ jsonrpc: "2.0", method: "turn/started", params: { threadId: "t1", turn: { id: "u1" } } });
  }
  reply({});
});
