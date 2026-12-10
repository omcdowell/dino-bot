/**
 * What Antigravity's ACP agent (`agy acp`) does that the protocol does not say, as rules for the ACP engine session
 * (session.ts). Ported from Paseo's Antigravity plugin (plugins/antigravity/src/server/provider.ts and tool-calls.ts,
 * commit 8d87e400b, Apache-2.0); each rule names the agy release it was seen on.
 */
import type { AcpRules, AcpToolCall } from "./session";

// agy reports an internal executor failure as assistant text framed "\n⚠ <message>\n" and still ends the turn with
// end_turn (seen on agy 1.5.17 to 1.5.19). The framed form may follow a reply; without the leading newline it only
// counts when it is the whole message, so a quote of one stays a reply.
const trailingExecutorError = /\n⚠ ((?:agent executor error|failed to construct executor): [^\r\n]+)\n$/;
const standaloneExecutorError = /^(?:⚠️?\s*)?((?:agent executor error|failed to construct executor): [^\r\n]+)\n?$/;

// agy 1.5.13 lists its built-in commands and the invocable skills in one ACP list.
const BUILT_IN_COMMANDS = new Set(["goal", "compact", "schedule", "browser", "plan", "grill-me", "teamwork", "learn", "boost"]);

// agy 1.5.21 relays a subagent's or workflow worker's approval-gated tool calls onto the parent session as
// `<child-session-uuid>:<call-id>`; the parent's own are `call_<id>`. Paseo issue 11541.
const RELAYED_SUBAGENT_CALL = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}:.+$/i;

/** The oldest agy whose ACP gives an ACP client every model (older ones restrict model access). */
export const MIN_AGY_VERSION = "1.5.1";

const record = (v: unknown): Record<string, unknown> | null => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null);

/** The text a tool's output is, for the timeline and the memory's log. */
function outputText(call: AcpToolCall): string | undefined {
  const out = record(call.output);
  if (out && typeof out.output === "string") return out.output; // run_command
  const texts = (call.content ?? []).flatMap((c) => {
    const inner = record(record(c)?.content);
    return inner?.type === "text" && typeof inner.text === "string" ? [inner.text] : [];
  });
  if (texts.length) return texts.join("\n");
  if (typeof call.output === "string") return call.output;
  return call.output === undefined || call.output === null ? undefined : JSON.stringify(call.output);
}

/**
 * A tool call as the bot's timeline and memory name it: agy's own tools by their name (run_command, write_file,
 * search_web, its reads), an MCP tool `mcp_<server>_<tool>` as `<server>.<tool>` without agy's `toolSummary`.
 */
export function antigravityTool(call: AcpToolCall, ctx: { mcpServerNames: readonly string[] }): { name: string; input: unknown; output?: string } {
  const wire = call.name ?? call.title ?? "tool";
  if (wire.startsWith("mcp_")) {
    const qualified = wire.slice("mcp_".length);
    // The wire uses the same separator inside names and between the server and the tool: only one server may fit.
    const servers = [...new Set(ctx.mcpServerNames)].filter((s) => qualified.startsWith(`${s}_`));
    const server = servers.length === 1 ? servers[0]! : null;
    const input = record(call.input);
    let args: unknown = call.input;
    if (input) {
      const { toolSummary: _summary, ...rest } = input;
      args = rest;
    }
    return { name: server ? `${server}.${qualified.slice(server.length + 1)}` : wire, input: args, output: outputText(call) };
  }
  let name = wire;
  // A read reports its file in `locations` or `Path`; keep agy's name, the input says what was read.
  if (!call.name && call.kind === "read") name = "read_file";
  return { name, input: call.input, output: outputText(call) };
}

export const ANTIGRAVITY_RULES: AcpRules = {
  tool: antigravityTool,
  includeToolCall: (id) => !RELAYED_SUBAGENT_CALL.test(id),
  // agy 1.5: a session/prompt while one runs steers the turn; the earlier prompt is answered at once (end_turn).
  steersIntoTurn: true,
  // COMPAT (Paseo antigravityAcpV1DeferredTurn): agy ends a turn while background tools still run; the turn stays open
  // until they finish, except a daemon (IsDaemon) and a recurring schedule, which agy leaves in progress for good.
  keepsTurnOpen(call) {
    const input = record(call.input);
    if (!input) return true;
    if (input.IsDaemon === true) return false;
    return !(call.name === "schedule" && typeof input.CronExpression === "string" && input.CronExpression.trim().length > 0);
  },
  turnFailure(stopReason, message) {
    if (stopReason !== "end_turn" || !message) return null;
    const trailing = trailingExecutorError.exec(message);
    if (trailing) return { message: trailing[1]!, answer: message.slice(0, trailing.index) };
    const whole = standaloneExecutorError.exec(message);
    return whole ? { message: whole[1]!, answer: "" } : null;
  },
  commandKind: (name) => (BUILT_IN_COMMANDS.has(name) ? "command" : "skill"),
  // The bot's standing instructions, appended to agy's own system prompt, only when agy says it takes them.
  systemPromptMeta(agentMeta, systemPrompt) {
    const ag = record(record(agentMeta)?.antigravity);
    const sp = record(ag?.systemPrompt);
    return sp?.append === true ? { antigravity: { systemPrompt: { append: systemPrompt } } } : null;
  },
};

/** The release `agy --version` printed (its first x.y.z), or null. */
export function agyVersion(stdout: string): string | null {
  return /\b\d+\.\d+\.\d+\S*/.exec(stdout)?.[0] ?? null;
}

/** Whether `version` is at least `minimum` (x.y.z; anything after is ignored). Unparsable: false. */
export function versionAtLeast(version: string, minimum = MIN_AGY_VERSION): boolean {
  const triplet = (v: string) => /\b(\d+)\.(\d+)\.(\d+)/.exec(v)?.slice(1).map(Number) ?? null;
  const a = triplet(version);
  const m = triplet(minimum)!;
  if (!a) return false;
  for (let k = 0; k < 3; k++) if (a[k] !== m[k]) return a[k]! > m[k]!;
  return true;
}
