// Codex review item 3 end to end, host and phone together with no fakes in the rooms path: the real RoomsService
// writes the post (with the outbox's clientMessageId as `cid`), rooms.thread goes over the wire (JSON and the RPC
// schema), and the phone reads it through the same thread query and outbox helpers the group screen uses. The
// rooms.post answer is dropped, so the outbox has nothing but the cid to match the ledger line with.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { QueryClient, QueryObserver, dehydrate, hydrate } from "@tanstack/react-query";
import { GroupsFile } from "../server/rooms/groups";
import { RoomSessions } from "../server/rooms/sessions";
import { RoomsService } from "../server/rooms/service";
import { roomsPostRpc, roomsThreadRpc } from "../shared/rooms/rpc";
import { setUserName } from "../shared/party";
import { cachedThreadOf, ROOMS_THREAD_CACHE_KEY, threadQueryOptions, type Thread } from "../client/group-cache";
import { outboxBubbles, type OutboxMessage } from "../client/group-outbox";
import { fakePaseo } from "./rooms-fakes";

setUserName("Sam");

const TMP = join(import.meta.dirname, "..", "..", "..", ".test-tmp-rooms-echo-e2e");
mkdirSync(TMP, { recursive: true });
after(() => rmSync(TMP, { recursive: true, force: true }));

const GROUP = "alarm-clock";
const GB = 1024 ** 3;

/** One host: a bots root with one room named GROUP, served by the real RoomsService, wire-checked. */
function host(name: string) {
  const base = mkdtempSync(join(TMP, `${name}-`));
  const botsRoot = join(base, "bots");
  const roomsRoot = join(base, "state", "bot-rooms");
  for (const bot of ["wallace", "scrat"]) {
    mkdirSync(join(botsRoot, bot), { recursive: true });
    writeFileSync(join(botsRoot, bot, ".optchat-profile"), `${bot}\n`);
  }
  writeFileSync(
    join(botsRoot, ".groups.json"),
    JSON.stringify({ v: 1, groups: [{ id: GROUP, name: "Alarm Clock", members: ["wallace", "scrat"], lead: "wallace" }] }),
  );
  const fake = fakePaseo();
  let n = 0;
  const service = new RoomsService({
    groups: new GroupsFile(botsRoot),
    sessions: new RoomSessions({ roomsRoot, botsRoot, optchatHome: join(base, "optchat"), memAvailable: async () => 8 * GB }),
    bots: async () => [
      { id: "wallace", name: "Wallace", icon: "Bot", avatarHash: null },
      { id: "scrat", name: "Scrat", icon: "Bot", avatarHash: null },
    ],
    mainChat: async () => null,
    assignDeps: () => {
      throw new Error("not used");
    },
    deliverDeps: () => ({
      openChat: async (bot) => ({ agentId: `main-${bot}` }),
      send: async () => {},
      forceQueued: async () => ({ result: "forced" }),
    }),
    dmRecords: () => [],
    push: { notify: async () => {} },
    ownerOf: async () => null,
    onChange: () => {},
    onError: (e) => {
      throw e;
    },
    newId: () => `01${name.toUpperCase()}${String(++n).padStart(4, "0")}`,
  });
  /** rooms.post as the outbox sends it; the answer comes back through the RPC schema. */
  const post = async (text: string, clientMessageId: string) => {
    const input = roomsPostRpc.input.parse({ groupId: GROUP, text, clientMessageId });
    return roomsPostRpc.output.parse(
      JSON.parse(JSON.stringify(await service.post(fake.paseo, input.groupId, input.text, { clientMessageId: input.clientMessageId }))),
    );
  };
  /** rooms.thread over the wire. */
  const thread = async () => roomsThreadRpc.output.parse(JSON.parse(JSON.stringify(await service.thread(fake.paseo, GROUP))));
  return { post, thread };
}

/** An outbox record whose rooms.post answer never arrived: still "sending", retrying, no output. */
const lost = (id: string, text: string): OutboxMessage => ({
  id,
  text,
  state: "sending",
  error: "Transport not connected",
  output: null,
  createdAt: 0,
});

/** What the group screen draws: the thread's bubbles plus the outbox bubbles it still shows. */
const bubbles = (thread: Thread, outbox: OutboxMessage[]) => thread.messages.length + outboxBubbles(outbox, thread.messages, GROUP).show.length;

/** Ten messages in the room, the last one posted from the outbox with its rooms.post answer dropped. */
async function tenWithLostAnswer(h: ReturnType<typeof host>) {
  for (let i = 0; i < 9; i++) await h.post(`message ${i}`, `m-${i}`);
  await h.post("ship it today?", "m-9"); // the answer is dropped on the floor
  return [lost("m-9", "ship it today?")];
}

test("room post with a lost answer, reconnect: 10 bubbles from a fresh read and from the cached thread", async () => {
  const a = host("a");
  const outbox = await tenWithLostAnswer(a);

  // Reconnect: the phone reads the thread (fresh read through the thread query).
  const phone = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const live = new QueryObserver(phone, threadQueryOptions(phone, GROUP, a.thread));
  const fresh = (await live.refetch()).data!;
  assert.equal(fresh.messages.length, 10);
  assert.equal(fresh.messages.at(-1)!.cid, "m-9", "the ledger line keeps its cid through the wire and normaliseThread");
  assert.equal(bubbles(fresh, outbox), 10, "fresh read: 10 bubbles, not 11");
  assert.deepEqual(outboxBubbles(outbox, fresh.messages, GROUP).settle, ["m-9"]);

  // The outbox retries the post on reconnect: answered from the ledger, nothing new written.
  const retry = await a.post("ship it today?", "m-9");
  assert.equal(retry.duplicate, true);
  assert.equal((await a.thread()).messages.length, 10);

  // App restart with the host away: the thread opens on the device copy (dehydrated/hydrated as the app does).
  const restarted = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  hydrate(restarted, JSON.parse(JSON.stringify(dehydrate(phone, { shouldDehydrateQuery: (q) => q.queryKey[1] === "thread-cache" }))));
  const offline = new QueryObserver(
    restarted,
    threadQueryOptions(restarted, GROUP, async () => {
      throw new Error("Transport not connected");
    }),
  );
  const cached = offline.getOptimisticResult(restarted.defaultQueryOptions(offline.options)).data!;
  assert.equal(cached.messages.length, 10);
  assert.equal(cachedThreadOf(restarted.getQueryData(ROOMS_THREAD_CACHE_KEY), GROUP)!.messages.at(-1)!.cid, "m-9");
  assert.equal(bubbles(cached, outbox), 10, "cached thread: 10 bubbles, not 11");
  phone.clear();
  restarted.clear();
});

test("two hosts with a room of the same name: a pending post on one is not settled by the other", async () => {
  const a = host("a");
  const b = host("b");
  // Host B's room has the same name, the same words, and owner posts of its own (other cids).
  for (let i = 0; i < 9; i++) await b.post(`message ${i}`, `b-${i}`);
  await b.post("ship it today?", "b-9");
  // Host A is away: its post waits in A's outbox, not written yet.
  const pendingOnA = [lost("a-1", "ship it today?")];

  const phoneB = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const threadB = (await new QueryObserver(phoneB, threadQueryOptions(phoneB, GROUP, b.thread)).refetch()).data!;
  assert.deepEqual(outboxBubbles(pendingOnA, threadB.messages, GROUP), { show: pendingOnA, settle: [] }, "B's live thread settles nothing of A's");
  const cachedB = cachedThreadOf(phoneB.getQueryData(ROOMS_THREAD_CACHE_KEY), GROUP)!;
  assert.deepEqual(outboxBubbles(pendingOnA, cachedB.messages, GROUP).settle, [], "nor does B's cached thread");

  // A comes back and takes the post (answer lost again): only A's own thread settles it.
  await a.post("ship it today?", "a-1");
  const phoneA = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const threadA = (await new QueryObserver(phoneA, threadQueryOptions(phoneA, GROUP, a.thread)).refetch()).data!;
  assert.deepEqual(outboxBubbles(pendingOnA, threadA.messages, GROUP).settle, ["a-1"]);
  assert.equal(bubbles(threadA, pendingOnA), 1);
  assert.equal(bubbles(threadB, pendingOnA), 11, "on B's thread A's post is still its own bubble");
  phoneA.clear();
  phoneB.clear();
});
