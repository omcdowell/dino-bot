/**
 * bot-room: a bot's main chat posts into a group chat it is a member of, answering a room message, or reads its history. Built like bot-dm: the wrapper identifies the caller (PASEO_AGENT_ID, never the message text) and the
 * Paseo bots plugin (`rooms.bot-post`) does the checks, the ledger write and the routing. See USAGE.
 */
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { exitAfterFlush } from "../server/cli-exit.ts";
import { BOT_ID_RE, GROUP_ID_RE } from "../shared/rooms/schema.ts";
import type { BotPostResult, BotReadResult } from "../server/rooms/service.ts";

export const PLUGIN_ID = "bots";
export const METHOD = "rooms.bot-post";
export const READ_METHOD = "rooms.bot-read";
/** Room message ids are ULIDs; anything id-like is passed on and checked against the ledger by the plugin. */
const RE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9:_-]{0,79}$/;
const MAX_TEXT = 8000;

const READ_MAX = 100;

export const USAGE = `Usage: bot-room post <group> --re <msg-id> (--text <body> | --file <path|->)
       bot-room read <group> [--before <msg-id> | --around <msg-id>] [--limit <n>]

Post into a group chat from your main chat, as yourself. This is the only way the group sees
anything you say: answer a "[room <group> msg <id> from <sender> ...]" message with it (the
message shows the exact command). Keep posts short: do long work in your chat, then post the result.

  <group>              the group id, e.g. alarm-clock
  --re <msg-id>        the room message this answers; the app shows the post as a reply to it
  --text <body>        the post (at most ${MAX_TEXT} chars)
  --file <path|->      read the post from a file, or stdin with -
  --from <bot>         operators only, outside any Paseo agent, with BOT_ROOM_OPERATOR=1

The Bots plugin checks it: you must be a member of the group, --re must be a message in that
group, and the post's hop is the --re message's hop + 1, at most 6. A post wakes only the members
it @names; a post that names nobody wakes nobody. Each wake counts toward the group's 6 bot wakes
per 10 minutes and the same pair and hourly limits as bot-dm; a refused wake is listed and the post
still lands. The same text re the same message is posted once (a retry is answered as a duplicate).
Exit: 0 posted (or already posted), 1 failed (daemon or plugin), 2 usage error, 3 refused.
Prints one JSON line.

read: the group's history, when you need more than your message carried. Prints the messages
oldest first, one "[<id>] <sender> (re <id>): <text>" line each, the same lines a group message
carries, then the command for the page before. Members only; reading marks nothing as seen.

  --before <msg-id>    the messages just before this one (page back from "(…N earlier: …)")
  --around <msg-id>    the messages around this one, it included
  --limit <n>          how many (default 20, at most ${READ_MAX})
Exit: 0 read, 1 failed, 2 usage error, 3 refused (not a member, no such message).`;

export class UsageError extends Error {}

export interface RoomPort {
  invoke(method: string, input: unknown): Promise<unknown>;
  close(): Promise<void>;
}

export type Deps = {
  env: NodeJS.ProcessEnv;
  connect: () => Promise<RoomPort>;
  readStdin: () => Promise<string>;
  out: (line: string) => void;
  err: (line: string) => void;
};

export type Result = { exit: number; output: Record<string, unknown> | null };

export async function run(argv: string[], deps: Deps): Promise<Result> {
  try {
    return await runInner(argv, deps);
  } catch (error) {
    if (error instanceof UsageError) {
      deps.err(`bot-room: ${error.message}`);
      return { exit: 2, output: null };
    }
    const message = error instanceof Error ? error.message : String(error);
    const hint = /does not contribute RPC/i.test(message) ? " (the Bots plugin running now has no bot-room support yet: it needs a plugin reload)" : "";
    deps.err(`bot-room: ${message}${hint}`);
    return { exit: 1, output: null };
  }
}

async function runInner(argv: string[], deps: Deps): Promise<Result> {
  const { env } = deps;
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        re: { type: "string" },
        before: { type: "string" },
        around: { type: "string" },
        limit: { type: "string" },
        text: { type: "string" },
        file: { type: "string" },
        from: { type: "string" },
        help: { type: "boolean", short: "h", default: false },
      },
    });
  } catch (error) {
    throw new UsageError(`${(error as Error).message}\n${USAGE}`);
  }
  const { values: opt, positionals } = parsed;
  if (opt.help || positionals[0] === "help") {
    deps.out(USAGE);
    return { exit: 0, output: null };
  }
  const [command, group, ...rest] = positionals;
  if (command === "read") return read(group, rest, opt, deps);
  if (command !== "post") throw new UsageError(`unknown command ${command === undefined ? "(none)" : JSON.stringify(command)}; the commands are post and read\n${USAGE}`);
  if (!group || rest.length) throw new UsageError("give exactly one group id: bot-room post <group> --re <msg-id> --text \"...\"");
  if (!GROUP_ID_RE.test(group)) throw new UsageError(`"${group}" is not a group id`);
  if (opt.re === undefined) throw new UsageError("--re <msg-id> is required: the room message this answers (the task's msg id)");
  if (!RE_ID_RE.test(opt.re)) throw new UsageError(`--re ${JSON.stringify(opt.re)} is not a room message id`);
  if ((opt.text === undefined) === (opt.file === undefined)) throw new UsageError("give exactly one of --text or --file");
  const body = (opt.text ?? (opt.file === "-" ? await deps.readStdin() : readFileSync(opt.file!, "utf8"))).trim();
  if (!body) throw new UsageError("empty message");
  if (body.length > MAX_TEXT) throw new UsageError(`the post is ${body.length} chars; at most ${MAX_TEXT}`);

  const input = { groupId: group, re: opt.re, text: body, ...caller(opt.from, env) };
  const res = (await call(deps, METHOD, input)) as BotPostResult;
  if (!res || typeof res !== "object" || typeof res.ok !== "boolean") throw new Error(`unexpected answer from ${METHOD}: ${JSON.stringify(res)}`);
  const output = { ...res, group, re: opt.re } as Record<string, unknown>;
  deps.out(JSON.stringify(output));
  if (!res.ok) {
    deps.err(`bot-room: refused (${res.code ?? "refused"}): ${res.reason ?? "no reason given"}`);
    return { exit: 3, output };
  }
  if (res.duplicate) deps.err(`bot-room: already posted as ${res.id}; nothing new written.`);
  for (const r of res.refused ?? []) deps.err(`bot-room: posted, but not passed to ${r.bot} (${r.reason})`);
  return { exit: 0, output };
}

/** Who is calling: the caller's agent (checked by the plugin), never the text; `--from` for operators. */
function caller(fromOpt: string | undefined, env: NodeJS.ProcessEnv): { agentId?: string; from?: string } {
  const agentId = env.PASEO_AGENT_ID || undefined;
  if (fromOpt !== undefined) {
    if (!BOT_ID_RE.test(fromOpt)) throw new UsageError(`"${fromOpt}" is not a bot name`);
    if (!agentId && env.BOT_ROOM_OPERATOR !== "1") throw new UsageError("--from is for operators outside a Paseo agent; set BOT_ROOM_OPERATOR=1");
    return { ...(agentId ? { agentId } : {}), from: fromOpt };
  }
  if (!agentId) throw new UsageError("not running inside a Paseo agent (no PASEO_AGENT_ID); only a bot's main chat uses its groups");
  return { agentId };
}

async function call(deps: Deps, method: string, input: unknown): Promise<unknown> {
  const port = await deps.connect();
  try {
    return await port.invoke(method, input);
  } finally {
    await port.close().catch(() => {});
  }
}

/** `bot-room read <group> [--before <id> | --around <id>] [--limit n]`: prints the lines, then the page-back command. */
async function read(
  group: string | undefined,
  rest: string[],
  opt: { before?: string; around?: string; limit?: string; re?: string; text?: string; file?: string; from?: string },
  deps: Deps,
): Promise<Result> {
  if (!group || rest.length) throw new UsageError("give exactly one group id: bot-room read <group> [--before <msg-id>]");
  if (!GROUP_ID_RE.test(group)) throw new UsageError(`"${group}" is not a group id`);
  if (opt.re !== undefined || opt.text !== undefined || opt.file !== undefined) throw new UsageError("read takes no --re, --text or --file");
  if (opt.before !== undefined && opt.around !== undefined) throw new UsageError("give --before or --around, not both");
  for (const id of [opt.before, opt.around]) if (id !== undefined && !RE_ID_RE.test(id)) throw new UsageError(`${JSON.stringify(id)} is not a room message id`);
  let limit: number | undefined;
  if (opt.limit !== undefined) {
    limit = Number(opt.limit);
    if (!Number.isInteger(limit) || limit < 1 || limit > READ_MAX) throw new UsageError(`--limit must be a whole number from 1 to ${READ_MAX}`);
  }
  const input = {
    groupId: group,
    ...(opt.before !== undefined ? { before: opt.before } : {}),
    ...(opt.around !== undefined ? { around: opt.around } : {}),
    ...(limit !== undefined ? { limit } : {}),
    ...caller(opt.from, deps.env),
  };
  const res = (await call(deps, READ_METHOD, input)) as BotReadResult;
  if (!res || typeof res !== "object" || typeof res.ok !== "boolean") throw new Error(`unexpected answer from ${READ_METHOD}: ${JSON.stringify(res)}`);
  if (!res.ok) {
    deps.err(`bot-room: refused (${res.code ?? "refused"}): ${res.reason ?? "no reason given"}`);
    return { exit: 3, output: res as unknown as Record<string, unknown> };
  }
  if (!res.lines.length) deps.out("(no messages)");
  for (const line of res.lines) deps.out(line);
  deps.out(res.older ? `(older: bot-room read ${group} --before ${res.older})` : "(this is the start of the group)");
  return { exit: 0, output: res as unknown as Record<string, unknown> };
}

/** Real process wiring, used by bin/bot-room.mjs: the same daemon connection as bot-dm. */
export async function main(): Promise<never> {
  const { cliDist, loadCliInternals } = await import("../bot-dm/paseo.ts");
  const result = await run(process.argv.slice(2), {
    env: process.env,
    connect: async () => {
      const { connectToDaemon, selectDaemonTarget } = await loadCliInternals(cliDist(process.env));
      const client = await connectToDaemon({ target: selectDaemonTarget({}) });
      if (typeof client.invokePluginRpc !== "function") {
        await client.close?.().catch(() => {});
        throw new Error("Paseo DaemonClient has no invokePluginRpc()");
      }
      return {
        invoke: (method, input) => client.invokePluginRpc(PLUGIN_ID, method, input),
        close: () => client.close(),
      };
    },
    readStdin: async () => {
      let data = "";
      for await (const chunk of process.stdin) data += chunk;
      return data;
    },
    out: (line) => process.stdout.write(`${line}\n`),
    err: (line) => process.stderr.write(`${line}\n`),
  });
  return exitAfterFlush(result.exit);
}
