// AppDriver over the real @getpaseo/client DaemonClient (see interface.mjs), configured as the phone
// app configures it: clientType mobile, providerSnapshots wire, password, and direct E2EE with the
// daemon's key (DinoBot's installer default: direct sockets must be end-to-end encrypted).
// What the app does on top of the client is copied in the smallest form that keeps its semantics:
//   - chat events come from the timeline observation (session-context.tsx), not client.on
//   - after a reconnect the open chat fetches its timeline after the last seen seq, and merges by seq
//   - the outbox (composer/outbox/sender.ts) resends with the same client message id until the
//     daemon acknowledges; the daemon de-dupes by that id
import { readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { assertDriver } from "./interface.mjs";

const now = () => performance.now();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * @param {{ tree: string, url: string, password: string, daemonPublicKeyB64?: string }} opts
 */
export async function createClientDriver(opts) {
  const { DaemonClient } = await import(`${opts.tree}/packages/client/dist/daemon-client.js`);
  let client = null;
  let observation = null;
  const observed = new Set();
  const eventListeners = new Set();
  const statusListeners = new Set();
  const chats = new Map(); // agentId -> { live: Map<seq,text>, caught: entries[], lastSeq, lastEpoch, turn }
  const outbox = new Map(); // id -> { id, agentId, text, state, attempts }
  let up = false;
  let draining = false;

  function chat(agentId) {
    if (!chats.has(agentId)) chats.set(agentId, { live: new Map(), caught: [], lastSeq: null, lastEpoch: null });
    return chats.get(agentId);
  }

  function make() {
    const cfg = {
      url: opts.url,
      clientId: `lab-${randomUUID()}`,
      clientType: "mobile",
      suppressSendErrors: true,
      providerSnapshots: "wire",
      password: opts.password,
    };
    // R11: config overrides for rollback runs (lab.mjs passes LAB_CLIENT_CFG through).
    Object.assign(cfg, JSON.parse(process.env.LAB_CLIENT_CFG || "{}"));
    if (opts.daemonPublicKeyB64) cfg.e2ee = { enabled: true, daemonPublicKeyB64: opts.daemonPublicKeyB64, minimumMode: "protected" };
    const c = new DaemonClient(cfg);
    c.subscribeConnectionStatus((s) => {
      const st = s.status === "connected" ? "up" : "down";
      const wasUp = up;
      up = st === "up";
      for (const l of statusListeners) l(st);
      if (up && !wasUp) onBackOnline();
    });
    return c;
  }

  function onBackOnline() {
    // The open chats catch up after the last seq they saw (what the app does when its socket returns).
    for (const agentId of observed) catchUp(agentId);
    void drain();
  }

  function catchUp(agentId) {
    const c = chat(agentId);
    if (c.lastSeq == null) return;
    client
      .fetchAgentTimeline(agentId, { direction: "after", cursor: { epoch: c.lastEpoch, seq: c.lastSeq }, limit: 200, projection: "projected" })
      .then((page) => {
        for (const e of page.entries ?? []) c.caught.push(e);
      })
      .catch(() => {});
  }

  function emit(agentId, ev) {
    for (const l of eventListeners) l(agentId, ev);
  }

  async function observe() {
    const prev = observation;
    observation = client.observeTimeline([...observed]);
    observation.subscribe({
      snapshot: () => {},
      update: (message) => {
        if (message?.type !== "agent_stream") return;
        const p = message.payload;
        const ev = p.event;
        const c = chat(p.agentId);
        if (p.seq != null) {
          // The app's sequence gate (session-stream-reducers.ts): a live seq past lastSeq + 1 is a gap
          // (events lost while the socket was replaced) and the chat fetches after lastSeq.
          if (c.lastSeq != null && p.epoch === c.lastEpoch && p.seq > c.lastSeq + 1) catchUp(p.agentId);
          c.lastSeq = Math.max(p.seq, c.lastEpoch === p.epoch ? (c.lastSeq ?? p.seq) : p.seq);
          c.lastEpoch = p.epoch;
        }
        const at = now();
        if (ev?.type === "timeline" && ev.item?.type === "assistant_message") {
          if (p.seq != null) c.live.set(p.seq, ev.item.text);
          // sentAt: the daemon's timestamp on this clock (performance.now() counts from timeOrigin).
          emit(p.agentId, { kind: "delta", text: ev.item.text, seq: p.seq, at, sentAt: Date.parse(p.timestamp) - performance.timeOrigin });
        } else if (ev?.type === "timeline" && ev.item?.type === "user_message") {
          c.live.clear();
          c.caught = [];
          emit(p.agentId, { kind: "user", text: ev.item.text, seq: p.seq, at });
        } else if (ev?.type === "turn_completed" || ev?.type === "turn_failed" || ev?.type === "turn_canceled") {
          emit(p.agentId, { kind: "done", seq: p.seq, at });
        }
      },
      error: () => {},
    });
    await observation.ready;
    void prev?.release?.().catch(() => {});
  }

  async function drain() {
    if (draining) return;
    draining = true;
    try {
      for (const rec of outbox.values()) {
        if (rec.state !== "outbox") continue;
        if (!up) break;
        rec.attempts += 1;
        try {
          await client.sendAgentMessage(rec.agentId, rec.text, { messageId: rec.id, activeTurnBehavior: "queue" });
          rec.state = "sent";
        } catch {
          // stays in the outbox; the next online edge or kick resends it with the same id
        }
      }
    } finally {
      draining = false;
    }
    if (up && [...outbox.values()].some((r) => r.state === "outbox")) {
      await sleep(500);
      void drain();
    }
  }

  const driver = {
    name: "client",
    async connect() {
      client = make();
      await client.connect();
      up = true;
      await Promise.all([
        client.fetchAgents({ subscribe: {} }),
        client.fetchWorkspaces?.({}).catch(() => null),
        client.listPlugins?.().catch(() => null),
      ]);
    },
    async createChat({ title, reply, intervalMs = 25, model = "ten-second-stream" }) {
      const featureValues = reply == null ? undefined : { mockStreamingAssistantResponse: reply, mockStreamingAssistantIntervalMs: intervalMs };
      const a = await client.createAgent({ provider: "mock", model, cwd: "/work/home", title, ...(featureValues ? { featureValues } : {}) });
      return { agentId: a.id };
    },
    async openChat(ref) {
      observed.add(ref.agentId);
      await Promise.all([observe(), client.fetchAgentTimeline(ref.agentId, { direction: "tail", limit: 40, projection: "projected" })]);
    },
    compose(ref, text) {
      const id = randomUUID();
      outbox.set(id, { id, agentId: ref.agentId, text, state: "outbox", attempts: 0 });
      void drain();
      return id;
    },
    outbox() {
      return [...outbox.values()].map(({ id, state, attempts }) => ({ id, state, attempts }));
    },
    onEvent(ref, fn) {
      const l = (agentId, ev) => agentId === ref.agentId && fn(ev);
      eventListeners.add(l);
      return () => eventListeners.delete(l);
    },
    onStatus(fn) {
      statusListeners.add(fn);
      return () => statusListeners.delete(fn);
    },
    async chatStatus(ref) {
      const r = await client.fetchAgent(ref.agentId);
      return r?.agent?.status ?? "unknown";
    },
    networkRegained() {
      // network-monitor.ts -> ensureConnectedAll({ verify: true })
      client?.ensureConnected?.({ verify: true });
      void drain();
    },
    visibleText(ref) {
      const c = chat(ref.agentId);
      const pieces = [];
      const covered = (s) => c.caught.some((e) => s >= e.seqStart && s <= e.seqEnd);
      for (const [seq, text] of c.live) if (!covered(seq)) pieces.push([seq, text]);
      // Catch-ups can overlap (reconnect and sequence gate both fetch): a projected entry whose seq
      // range lies inside another fetched entry's range is superseded by it, as the app merges by range.
      const assistant = c.caught.filter((e) => e.item?.type === "assistant_message");
      const kept = assistant.filter(
        (e, i) =>
          !assistant.some(
            (o, j) =>
              j !== i &&
              o.seqStart <= e.seqStart &&
              o.seqEnd >= e.seqEnd &&
              (o.seqStart < e.seqStart || o.seqEnd > e.seqEnd || j < i),
          ),
      );
      for (const e of kept) pieces.push([e.seqStart, e.item.text]);
      return pieces.sort((a, b) => a[0] - b[0]).map((p) => p[1]).join("");
    },
    async transcript(ref) {
      const page = await client.fetchAgentTimeline(ref.agentId, { direction: "tail", limit: 200, projection: "projected" });
      return (page.entries ?? [])
        .map((e) => e.item)
        .filter((i) => i?.type === "user_message" || i?.type === "assistant_message")
        .map((i) => ({ role: i.type === "user_message" ? "user" : "assistant", text: i.text }));
    },
    async close() {
      await client?.close();
    },
    /** R11: the outbox's photo upload (DaemonClient.uploadFile). */
    upload(input) {
      return client.uploadFile(input);
    },
    whenUp() {
      return up ? Promise.resolve() : new Promise((res) => { const off = driver.onStatus((s) => { if (s === "up") { off(); res(); } }); });
    },
  };
  return assertDriver(driver);
}

export function readDaemonKey(path) {
  return JSON.parse(readFileSync(path, "utf8")).publicKeyB64;
}
