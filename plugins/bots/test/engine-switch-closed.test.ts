/**
 * A bot's chat after another engine host took its profile (an engine switch, or an old chat of the bot on another
 * engine opened again): the chat's next message goes to the bot's live engine, never to the closed one.
 *
 * Live run, 17 Dec: a bot switched to Antigravity; the phone then opened the bot's archived Claude Code chat, whose
 * open took the profile (CcHost.engine -> release -> AgyHost.releaseIdle) and closed the idle agy engine. The agy chat
 * still held that engine, and its next message failed with "the engine session is closed" ("Message not delivered").
 */
import { strict as assert } from "node:assert";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import type { ProviderEvent } from "@getpaseo/plugin/server/provider";
import { parseAgyModels } from "../server/agy/cli";
import { AgyHost } from "../server/agy/engine";
import { createAgyProvider } from "../server/agy/provider";
import { CcHost } from "../server/cc/engine";
import { createCcProvider } from "../server/cc/provider";
import { acpSession } from "../server/engine/acp/session";
import { FakeAgent, TEST_TIMEOUTS, until } from "./acp-fake-agent";

// Short paths: the profile's lock socket must fit the system's socket path limit in a deep checkout.
const TMP = join(import.meta.dirname, "..", ".test-tmp-esw");
rmSync(TMP, { recursive: true, force: true });
mkdirSync(TMP, { recursive: true });
const cleanup: Array<() => Promise<unknown>> = [];
after(async () => {
  for (const c of cleanup.reverse()) await c().catch(() => {});
  rmSync(TMP, { recursive: true, force: true });
});

const MODELS = ["gemini-pro\tGemini Pro", "gemini-flash\tGemini Flash"].join("\n");

let k = 0;
async function bench() {
  const agent = await new FakeAgent().listen();
  cleanup.push(() => agent.close());
  const root = join(TMP, `${++k}`);
  const bots = join(root, "b");
  const oc = join(root, "o");
  mkdirSync(join(bots, "kit"), { recursive: true });
  writeFileSync(join(bots, "kit", ".optchat-profile"), "kit\n");
  const profile = join(oc, "profiles", "kit");
  mkdirSync(profile, { recursive: true });
  writeFileSync(join(profile, "config.json"), JSON.stringify({}));
  // The two hosts as the daemon wires them (index.server.ts): each lets the other's idle engine go first.
  let agyHost: AgyHost | null = null;
  const ccHost = new CcHost(join(root, "cc"), async (bot) => agyHost?.releaseIdle(bot));
  agyHost = new AgyHost(join(root, "ah"), async (bot) => ccHost.releaseIdle(bot));
  const host = agyHost;
  cleanup.push(() => ccHost.close());
  cleanup.push(() => host.close());
  const opts = { env: { ...process.env, DINOBOT_USER: "Owner" }, catalogue: () => parseAgyModels(MODELS), acp: (o: Parameters<typeof acpSession>[0]) => acpSession({ ...o, ...agent.sessionOptions(), timeouts: TEST_TIMEOUTS }) };
  // The provider opens engines with its own options; the test's (the fake agent) are the ones the host keeps using.
  const engine = host.engine.bind(host);
  host.engine = (bot, dir) => engine(bot, dir, opts);
  const provider = createAgyProvider({ host, botsRoot: bots, optchatHome: oc, models: async () => parseAgyModels(MODELS) });
  const conn = await provider.connect({ versions: [1], capabilities: ["prompt.message", "prompt.steer", "session.persistence"] });
  cleanup.push(() => conn.close());
  const events: ProviderEvent[] = [];
  conn.onEvent((x) => events.push(x));
  await conn.send({ type: "session.open", requestId: "r1", sessionId: "s1", history: "skip", config: { cwd: join(bots, "kit"), env: {}, mcpServers: {}, settings: {}, persist: true, model: "gemini-flash" } } as never);
  await until(() => events.some((x) => x.type === "session.ready"), "the chat");
  let n = 0;
  /** One message from the chat, answered by the fake agy; throws with the chat's error if it was not delivered. */
  const exchange = async (text: string) => {
    const id = `c${++n}`;
    const before = agent.prompts.length;
    await conn.send({ type: "session.prompt", sessionId: "s1", prompt: { clientMessageId: id, delivery: "auto", input: { type: "message", content: [{ type: "text", text }] } } } as never);
    await until(
      () => agent.prompts.length > before || events.some((x) => (x.type === "session.notice" && x.notice.id === `undelivered-${id}`) || (x.type === "session.turn" && x.turnId === id && x.state === "failed")),
      `${id}: the prompt or its failure`,
    );
    const failed = events.find((x) => (x.type === "session.notice" && x.notice.id === `undelivered-${id}`) || (x.type === "session.turn" && x.turnId === id && x.state === "failed"));
    if (failed) throw new Error(`${id} not delivered: ${JSON.stringify(failed)}`);
    await agent.say([`reply to ${text}`]);
    await agent.finish();
    await until(() => events.some((x) => x.type === "session.turn" && x.turnId === id && x.state === "completed"), `${id}: its turn's end`);
  };
  return { agent, host, ccHost, profile, events, exchange };
}

describe("engine switch: a chat never keeps a closed engine", () => {
  it("an agy chat whose engine another host closed (the bot's old Claude Code chat opened again) still delivers", async () => {
    const { host, ccHost, profile, exchange } = await bench();
    await exchange("first");
    const before = host.engines.get("kit")!;
    // What opening the bot's archived Claude Code chat does: the cc host takes the profile from the idle agy engine.
    await ccHost.engine("kit", profile);
    assert.equal(host.engines.has("kit"), false, "the agy engine let the profile go");
    await exchange("a long message after the switch");
    const now = host.engines.get("kit");
    assert.ok(now && now !== before && !now.closed, "the chat runs on a new, open agy engine");
    assert.equal(ccHost.engines.has("kit"), false, "the profile came back from Claude Code");
  });

  it("back and forth: every send after each switch is delivered, on the model the chat picked", async () => {
    const { agent, host, ccHost, profile, exchange } = await bench();
    for (let i = 0; i < 3; i++) {
      await exchange(`round ${i}`);
      await ccHost.engine("kit", profile);
      assert.equal(host.engines.has("kit"), false);
    }
    await exchange("last");
    // Each new engine runs on the chat's model (set on every new agy session).
    assert.equal(agent.prompts.length, 4);
    assert.equal(agent.configSets.filter(([id, v]) => id === "model" && v === "gemini-flash").length, 4, "every turn on the chat's model");
  });
});

describe("engine switch: a Claude Code chat never keeps a closed engine", () => {
  it("a Claude Code chat whose engine the agy host closed puts its next message in the bot's open engine", async () => {
    const agent = await new FakeAgent().listen();
    cleanup.push(() => agent.close());
    const root = join(TMP, "cc");
    const bots = join(root, "b");
    const oc = join(root, "o");
    mkdirSync(join(bots, "kit"), { recursive: true });
    writeFileSync(join(bots, "kit", ".optchat-profile"), "kit\n");
    const profile = join(oc, "profiles", "kit");
    mkdirSync(profile, { recursive: true });
    writeFileSync(join(profile, "config.json"), JSON.stringify({}));
    let agyHost: AgyHost | null = null;
    const ccHost = new CcHost(join(root, "cc"), async (bot) => agyHost?.releaseIdle(bot));
    agyHost = new AgyHost(join(root, "ah"), async (bot) => ccHost.releaseIdle(bot));
    const host = agyHost;
    cleanup.push(() => ccHost.close());
    cleanup.push(() => host.close());
    const launcher = { ensure: async () => {}, restart: async () => {}, running: async () => true, interrupt: async () => {} };
    const provider = createCcProvider({ host: ccHost, launcher: launcher as never, botsRoot: bots, optchatHome: oc, models: async () => [] });
    const conn = await provider.connect({ versions: [1], capabilities: ["prompt.message", "session.persistence"] });
    cleanup.push(() => conn.close());
    const events: ProviderEvent[] = [];
    conn.onEvent((x) => events.push(x));
    await conn.send({ type: "session.open", requestId: "r1", sessionId: "s1", history: "skip", config: { cwd: join(bots, "kit"), env: {}, mcpServers: {}, settings: {}, persist: true } } as never);
    await until(() => events.some((x) => x.type === "session.ready"), "the chat");
    const before = ccHost.engines.get("kit")!;
    for (const [i, id] of ["c1", "c2", "c3"].entries()) {
      // The bot's Antigravity chat opened (an engine switch, or its other chat): the agy host takes the profile.
      await host.engine("kit", profile, { env: { ...process.env, DINOBOT_USER: "Owner" }, catalogue: () => parseAgyModels(MODELS), acp: (o) => acpSession({ ...o, ...agent.sessionOptions(), timeouts: TEST_TIMEOUTS }) });
      assert.equal(ccHost.engines.has("kit"), false, `${i}: Claude Code let the profile go`);
      await conn.send({ type: "session.prompt", sessionId: "s1", prompt: { clientMessageId: id, delivery: "auto", input: { type: "message", content: [{ type: "text", text: `message ${i}` }] } } } as never);
      await until(() => events.some((x) => x.type === "session.prompt_result" && x.clientMessageId === id), `${id}: its result`);
      const now = ccHost.engines.get("kit");
      assert.ok(now && now !== before && !now.closed, `${id}: a new, open Claude Code engine`);
      assert.equal(now.known(id), "waiting", `${id}: in the open engine's inbox, not a closed one's`);
      assert.equal(host.engines.has("kit"), false, `${id}: the agy engine let the profile go`);
      assert.ok(!events.some((x) => x.type === "session.notice" || (x.type === "session.turn" && x.state === "failed")), `${id}: nothing failed`);
      // The next round's agy open takes it again only from an idle engine: the waiting message is dropped here.
      now.cancel(id);
    }
  });
});
