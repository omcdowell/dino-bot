/**
 * GR1 (option B): bots read group history. `bot-room read` paging, the reply chain in a block past the catch-up cap,
 * the "(…N earlier: bot-room read …)" hint and the first-block group description.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { GroupsFile, createGroup, renameGroup } from "../server/rooms/groups";
import { readDeliveryState, catchUp, blockText } from "../server/rooms/delivery";
import { RoomSessions } from "../server/rooms/sessions";
import { RoomsService, READ_MAX } from "../server/rooms/service";
import { roomsBotReadRpc } from "../shared/rooms/rpc";
import { DIGEST_MAX_BYTES, DIGEST_MAX_MSGS, type Group, type RoomMessage } from "../shared/rooms/schema";
import { run, type Deps } from "../bot-room/cli.ts";
import { fakePaseo, fixture } from "./rooms-fakes";
import { setUserName } from "../shared/party";

setUserName("Sam");

const NAMES: Record<string, string> = { wallace: "Wallace", scrat: "Scrat", peggy: "Peggy" };
const GB = 1024 ** 3;

function setup(groups?: unknown) {
  const fx = fixture(["wallace", "scrat", "peggy"], groups);
  let n = 0;
  const fake = fakePaseo();
  const sessions = new RoomSessions({ roomsRoot: fx.roomsRoot, botsRoot: fx.botsRoot, optchatHome: fx.optchatHome, memAvailable: async () => 8 * GB });
  const sent: Array<{ agentId: string; text: string }> = [];
  const service = new RoomsService({
    groups: new GroupsFile(fx.botsRoot),
    sessions,
    bots: async () => Object.entries(NAMES).map(([id, name]) => ({ id, name, icon: "Bot", avatarHash: null })),
    mainChat: async () => null,
    assignDeps: () => ({
      openChat: async (bot) => ({ agentId: `main-${bot}` }),
      send: async (agentId, text) => {
        sent.push({ agentId, text });
      },
    }),
    ownerOf: async (_p, agentId) => (agentId.startsWith("main-") ? agentId.slice(5) : null),
    newId: () => `01M${String(++n).padStart(4, "0")}`,
  });
  const dir = join(fx.roomsRoot, "alarm-clock");
  return {
    ...fx,
    service,
    sent,
    dir,
    to: (bot: string) => sent.filter((s) => s.agentId === `main-${bot}`),
    post: (text: string) => service.post(fake.paseo, "alarm-clock", text),
    botPost: (bot: string, re: string, text: string) => service.botPost(fake.paseo, { groupId: "alarm-clock", re, text, agentId: `main-${bot}` }),
    read: (bot: string, opts: { before?: string; around?: string; limit?: number } = {}) =>
      service.botRead(fake.paseo, { groupId: "alarm-clock", agentId: `main-${bot}`, ...opts }),
    readAs: (agentId: string) => service.botRead(fake.paseo, { groupId: "alarm-clock", agentId }),
    cleanup: () => rmSync(fx.base, { recursive: true, force: true }),
  };
}

/** Sam talks to Wallace (the lead) `count` times: Wallace is woken each time, Scrat and Peggy never. */
async function chatter(s: ReturnType<typeof setup>, count: number) {
  const ids: string[] = [];
  for (let i = 1; i <= count; i++) ids.push((await s.post(`note ${i}`)).id);
  return ids;
}

test("bot-room read: newest page by default, --before pages back, --around centres, --limit caps at READ_MAX", async () => {
  const s = setup();
  try {
    const ids = await chatter(s, 45);
    const last = await s.read("scrat");
    assert.equal(last.ok, true);
    assert.equal(last.lines.length, 20);
    assert.equal(last.lines[0], `[${ids[25]}] Sam: note 26`);
    assert.equal(last.lines.at(-1), `[${ids[44]}] Sam: note 45`);
    assert.equal(last.older, ids[25]);
    assert.ok(roomsBotReadRpc.output.safeParse(last).success);

    const back = await s.read("scrat", { before: last.older!, limit: 10 });
    assert.deepEqual(back.lines.map((l) => l.slice(1, 8)), ids.slice(15, 25));
    const start = await s.read("scrat", { before: ids[3] });
    assert.deepEqual([start.lines.length, start.older], [3, null], "the first page says there is nothing older");

    const around = await s.read("scrat", { around: ids[10], limit: 5 });
    assert.deepEqual(around.lines.map((l) => l.slice(1, 8)), ids.slice(8, 13));
    const aroundEnd = await s.read("scrat", { around: ids[44], limit: 6 });
    assert.deepEqual(aroundEnd.lines.map((l) => l.slice(1, 8)), ids.slice(39, 45), "a full page at the end");

    assert.equal((await s.read("scrat", { limit: 1000 })).lines.length, Math.min(45, READ_MAX));
  } finally {
    s.cleanup();
  }
});

test("bot-room read: a reply shows its re; an unknown id and a non-member are refused", async () => {
  const s = setup({
    v: 1,
    groups: [
      { id: "alarm-clock", name: "Alarm Clock", members: ["wallace", "scrat"], leads: ["wallace"] },
      { id: "other", name: "Other", members: ["wallace", "peggy"], leads: ["wallace"] },
    ],
  });
  try {
    const q = await s.post("when?");
    const a = await s.botPost("wallace", q.id, "3 Nov.\nmaybe 4");
    const page = await s.read("scrat");
    assert.deepEqual(page.lines, [`[${q.id}] Sam: when?`, `[${a.id}] Wallace (re ${q.id}): 3 Nov.\n    maybe 4`]);
    assert.deepEqual(await s.read("scrat", { before: "01MNOPE" }), { ok: false, lines: [], older: null, code: "unknown_re", reason: "no message 01MNOPE in alarm-clock" });
    const peggy = await s.read("peggy");
    assert.deepEqual([peggy.ok, peggy.code, peggy.lines], [false, "not_member", []]);
    const room = await s.readAs("room-agent-x");
    assert.equal(room.code, "not_bot");
  } finally {
    s.cleanup();
  }
});

test("bot-room read: read only, the seen cursor and deliveries are not touched", async () => {
  const s = setup();
  try {
    await chatter(s, 5);
    const before = readFileSync(join(s.dir, "delivery.json"), "utf8");
    await s.read("wallace");
    await s.read("scrat", { limit: 2 });
    assert.equal(readFileSync(join(s.dir, "delivery.json"), "utf8"), before);
    assert.equal(readDeliveryState(s.dir).seen.scrat, undefined);
  } finally {
    s.cleanup();
  }
});

test("reply chain: a block answering an old message carries its parents under 'Replying to:', past the 20-line cap", async () => {
  const s = setup();
  try {
    const q = await s.post("@scrat what broke the 7am alarm?");
    const a = await s.botPost("scrat", q.id, "cron lost its PATH");
    const ids = await chatter(s, 30);
    // Wallace answers Scrat's old line and names Peggy, who has never had a block from this group.
    const w = await s.botPost("wallace", a.id!, "@peggy can you fix the PATH?");
    assert.deepEqual(w.to, ["peggy"]);
    const block = s.to("peggy").at(-1)!.text;
    const replying = block.split("Replying to:\n")[1]!.split("\n").slice(0, 2);
    assert.deepEqual(replying, [`  [${q.id}] Sam: @scrat what broke the 7am alarm?`, `  [${a.id}] Scrat (re ${q.id}): cron lost its PATH`]);
    // The catch-up is still the newest 20, and the cut line says how to page back.
    const shown = block.match(/^ {2}\[01M\d+\] Sam: note \d+$/gm)!;
    assert.equal(shown.length, DIGEST_MAX_MSGS);
    assert.match(block, new RegExp(`\\n {2}\\(…10 earlier: bot-room read alarm-clock --before ${ids[10]}\\)\\n {2}\\[${ids[10]}\\] Sam: note 11\\n`));
    assert.match(block, /\nMembers: Wallace \(lead\), Scrat, Peggy \(you\)\.\n---\nWallace: @peggy can you fix the PATH\?\n/);
  } finally {
    s.cleanup();
  }
});

test("reply chain: at most 5 hops, the nearest parent kept even over the byte cap, the catch-up gives way", () => {
  const group: Group = { id: "g", name: "G", members: ["a", "b"], leads: ["a"] };
  const m = (i: number, text: string, re?: number): RoomMessage => ({
    v: 1, id: `01M${String(i).padStart(4, "0")}`, ts: "2026-12-11T10:00:00.000Z", group: "g", from: "a", text, hop: 0, to: [], ...(re ? { re: `01M${String(re).padStart(4, "0")}` } : {}),
  });
  // 1 <- 2 <- ... <- 7 (each replies to the one before), then the current message replies to 7.
  const thread = Array.from({ length: 7 }, (_, i) => m(i + 1, `t${i + 1}`, i ? i : undefined));
  const cur = m(8, "now", 7);
  const deep = catchUp([...thread, cur], "b", undefined, cur.id);
  assert.deepEqual(deep.chain.map((x) => x.text), ["t3", "t4", "t5", "t6", "t7"]);
  assert.deepEqual(deep.lines.map((x) => x.text), ["t1", "t2"], "chain lines are not repeated in the catch-up");

  const huge = "x".repeat(DIGEST_MAX_BYTES + 10);
  const big = [m(1, "small"), m(2, huge), m(3, "y", 2)];
  const cur2 = m(4, "go", 3);
  const out = catchUp([...big, cur2], "b", undefined, cur2.id);
  assert.deepEqual(out.chain.map((x) => x.id), ["01M0003"], "the parent always; its over-cap parent left for bot-room read");
  assert.ok(out.lines.every((x) => x.text !== huge));
  const text = blockText({ group, msg: cur2, bot: "b", reason: "bot", earlier: out });
  assert.match(text, /\nReplying to:\n {2}\[01M0003\] a \(re 01M0002\): y\n---\n/);
});

test("first block: the group's description and members; later blocks and a group without one leave it out", async () => {
  const s = setup({
    v: 1,
    groups: [{ id: "alarm-clock", name: "Alarm Clock", members: ["wallace", "scrat", "peggy"], leads: ["wallace", "scrat"], description: "  Fix the alarm\n clock app.  " }],
  });
  try {
    await s.post("hello");
    const first = s.to("wallace").at(-1)!.text;
    assert.match(first, /\nAbout this group: Fix the alarm clock app\.\nMembers: Wallace \(lead, you\), Scrat \(lead\), Peggy\.\n---\nSam: hello\n/);
    await s.post("again");
    assert.doesNotMatch(s.to("wallace").at(-1)!.text, /About this group|Members:|Earlier in the group/);
  } finally {
    s.cleanup();
  }
  const plain = setup();
  try {
    await plain.post("hi");
    const text = plain.to("wallace").at(-1)!.text;
    assert.doesNotMatch(text, /About this group/);
    assert.match(text, /\nMembers: Wallace \(lead, you\), Scrat, Peggy\.\n/);
  } finally {
    plain.cleanup();
  }
});

test("group description: loaded, set at create, changed or removed with rename, kept by a members edit", () => {
  const fx = fixture(["wallace", "scrat", "peggy"]);
  try {
    const file = new GroupsFile(fx.botsRoot);
    const g = createGroup(file, fx.botsRoot, { id: "launch", name: "Launch", members: ["wallace", "scrat"], leads: ["wallace"], description: " Ship v2 " });
    assert.equal(g.description, "Ship v2");
    file.setMembers("launch", ["wallace", "scrat", "peggy"], ["wallace"]);
    assert.equal(file.get("launch")!.description, "Ship v2");
    renameGroup(file, "launch", "Launch!");
    assert.equal(file.get("launch")!.description, "Ship v2", "rename alone keeps it");
    renameGroup(file, "launch", "Launch!", "Ship v3");
    assert.equal(file.get("launch")!.description, "Ship v3");
    renameGroup(file, "launch", "Launch!", "");
    assert.equal(file.get("launch")!.description, undefined);
    assert.equal(file.get("alarm-clock")!.description, undefined);
    const raw = JSON.parse(readFileSync(file.filePath, "utf8"));
    raw.groups[0].description = 5;
    writeFileSync(file.filePath, JSON.stringify(raw));
    file.invalidate();
    assert.match(file.read().errors.join("\n"), /description must be text/);
  } finally {
    rmSync(fx.base, { recursive: true, force: true });
  }
});

function cli(env: NodeJS.ProcessEnv, answer: unknown) {
  const calls: Array<{ method: string; input: any }> = [];
  const out: string[] = [];
  const err: string[] = [];
  const d: Deps = {
    env,
    connect: async () => ({
      invoke: async (method, input) => {
        calls.push({ method, input });
        return answer;
      },
      close: async () => {},
    }),
    readStdin: async () => "",
    out: (l) => out.push(l),
    err: (l) => err.push(l),
  };
  return { d, calls, out, err };
}

test("bot-room read CLI: sends the page request, prints the lines then the page-back command; refusals exit 3", async () => {
  const w = cli({ PASEO_AGENT_ID: "agent-peggy" }, { ok: true, lines: ["[01M2] Sam: hi"], older: "01M2" });
  assert.equal((await run(["read", "alarm-clock", "--before", "01M9", "--limit", "5"], w.d)).exit, 0);
  assert.deepEqual(w.calls, [{ method: "rooms.bot-read", input: { groupId: "alarm-clock", before: "01M9", limit: 5, agentId: "agent-peggy" } }]);
  assert.deepEqual(w.out, ["[01M2] Sam: hi", "(older: bot-room read alarm-clock --before 01M2)"]);

  const start = cli({ PASEO_AGENT_ID: "a" }, { ok: true, lines: [], older: null });
  await run(["read", "g1"], start.d);
  assert.deepEqual(start.out, ["(no messages)", "(this is the start of the group)"]);

  const no = cli({ PASEO_AGENT_ID: "a" }, { ok: false, lines: [], older: null, code: "not_member", reason: "peggy is not a member" });
  assert.equal((await run(["read", "g1"], no.d)).exit, 3);
  assert.match(no.err.join("\n"), /refused \(not_member\): peggy is not a member/);

  for (const argv of [["read"], ["read", "g1", "--before", "a b"], ["read", "g1", "--before", "01M1", "--around", "01M2"], ["read", "g1", "--limit", "0"], ["read", "g1", "--limit", "101"], ["read", "g1", "--text", "x"]]) {
    const u = cli({ PASEO_AGENT_ID: "a" }, null);
    assert.equal((await run(argv, u.d)).exit, 2, argv.join(" "));
    assert.equal(u.calls.length, 0);
  }
  const help = cli({}, null);
  await run(["--help"], help.d);
  assert.match(help.out.join("\n"), /bot-room read <group> \[--before <msg-id> \| --around <msg-id>\] \[--limit <n>\]/);
});
