// AppDriver over the real iOS app on a simulator (see test/lab/driver/interface.mjs), so R1's
// journeys run unchanged on the simulator layer.
//   - what the person does goes through the app: Maestro taps the composer, types and sends;
//     chats open by deep link (the route a notification opens)
//   - what the app shows is read from the screen: the accessibility tree (maestro hierarchy),
//     polled while a chat is open, so visibleText() is the text on screen, not a client's model
//   - when things happened is read on the daemon: a side client (straight to the daemon, not
//     through the link) reports user rows, deltas and turn ends as the daemon records them
//   - the link is the layer's TCP proxy between the app and the daemon (link-proxy.mjs)
// The sim layer is not a latency gate: Maestro takes seconds per action. It checks behaviour (no
// gaps, no repeats, every message once and in order) on the real app and renderer.
import { randomUUID } from "node:crypto";
import { assertDriver } from "../../lab/driver/interface.mjs";
import { screenTexts } from "./maestro.mjs";

const now = () => performance.now();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function encodeWorkspaceSegment(id) {
  return /^[A-Za-z0-9._~-]+$/.test(id) ? id : `b64_${Buffer.from(id, "utf8").toString("base64url")}`;
}

export function chatUrl({ scheme, serverId, workspaceId, agentId }) {
  return `${scheme}://h/${encodeURIComponent(serverId)}/workspace/${encodeWorkspaceSegment(workspaceId)}?open=${encodeURIComponent(`agent:${agentId}`)}`;
}

/**
 * @param {{ observer: object, maestro: object, simctl: object, link: object, scheme: string, appId: string,
 *           serverId: string, proxyPort: number, cwd: string, pollMs?: number, log?: (s: string) => void }} o
 */
export function createSimulatorDriver(o) {
  const c = o.observer;
  const log = o.log ?? (() => {});
  const eventListeners = new Set();
  const statusListeners = new Set();
  const outbox = new Map(); // id -> { id, agentId, text, state, attempts }
  const observed = new Set();
  let observation = null;
  let paired = false;
  let screen = { texts: [], at: 0, tree: null };
  let polling = null;
  let openRef = null;

  function emit(agentId, ev) {
    for (const l of eventListeners) l(agentId, ev);
  }

  async function observe() {
    const prev = observation;
    observation = c.observeTimeline([...observed]);
    observation.subscribe({
      snapshot: () => {},
      update: (message) => {
        if (message?.type !== "agent_stream") return;
        const p = message.payload;
        const ev = p.event;
        const at = now();
        if (ev?.type === "timeline" && ev.item?.type === "assistant_message") emit(p.agentId, { kind: "delta", text: ev.item.text, seq: p.seq, at });
        else if (ev?.type === "timeline" && ev.item?.type === "user_message") {
          for (const r of outbox.values()) if (r.agentId === p.agentId && r.text === ev.item.text) r.state = "sent";
          emit(p.agentId, { kind: "user", text: ev.item.text, seq: p.seq, at });
        } else if (ev?.type === "turn_completed" || ev?.type === "turn_failed" || ev?.type === "turn_canceled") emit(p.agentId, { kind: "done", seq: p.seq, at });
      },
      error: () => {},
    });
    await observation.ready;
    void prev?.release?.().catch(() => {});
  }

  async function refreshScreen() {
    try {
      const tree = await o.maestro.hierarchy();
      screen = { texts: screenTexts(tree), at: now(), tree };
    } catch (e) {
      log(`hierarchy: ${e.message}`);
    }
    return screen;
  }

  function startPolling() {
    if (polling) return;
    let stop = false;
    const loop = (async () => {
      while (!stop) {
        // Never ahead of the person: a poll waits for queued taps and typing.
        await o.maestro.idle();
        if (stop) break;
        await refreshScreen();
        await sleep(o.pollMs ?? 500);
      }
    })();
    polling = { stop: async () => { stop = true; await loop; } };
  }

  async function stopPolling() {
    const p = polling;
    polling = null;
    await p?.stop();
  }

  async function mustFlow(name, env, opts) {
    const r = await o.maestro.flow(name, env, opts);
    if (!r.ok) throw new Error(`Maestro flow ${name} failed (see its log): ${r.out.split("\n").filter((l) => /fail|error|not found/i.test(l)).slice(-3).join(" | ")}`);
    return r;
  }

  const driver = {
    name: "simulator",
    /** Cold start: the first call pairs the freshly installed app with the daemon (through the link). */
    async connect() {
      if (!paired) {
        await mustFlow("pair", { PORT: String(o.proxyPort) });
        paired = true;
      }
    },
    async createChat({ title, reply, intervalMs = 25, model = "ten-second-stream", provider = "mock" }) {
      const featureValues = reply == null ? undefined : { mockStreamingAssistantResponse: reply, mockStreamingAssistantIntervalMs: intervalMs };
      const a = await c.createAgent({
        provider,
        ...(provider === "mock" ? { model, modeId: "load-test" } : {}),
        cwd: o.cwd,
        title,
        ...(featureValues && provider === "mock" ? { featureValues } : {}),
      });
      return { agentId: a.id, workspaceId: a.workspaceId, title };
    },
    async openChat(ref) {
      if (!ref.workspaceId) {
        const r = await c.fetchAgent(ref.agentId);
        ref.workspaceId = r?.agent?.workspaceId;
      }
      observed.add(ref.agentId);
      await observe();
      await o.maestro.idle();
      await o.simctl.openUrl(chatUrl({ scheme: o.scheme, serverId: o.serverId, workspaceId: ref.workspaceId, agentId: ref.agentId }));
      await mustFlow("wait-composer", {});
      openRef = ref;
      startPolling();
    },
    compose(ref, text) {
      const id = randomUUID();
      const rec = { id, agentId: ref.agentId, text, state: "outbox", attempts: 1 };
      outbox.set(id, rec);
      void o.maestro.flow("compose", { TEXT: text }).then((r) => { if (!r.ok) rec.error = "compose flow failed"; });
      return id;
    },
    /** Types and queues `text`, then "Send now" on its queued bubble: steers the running turn. */
    queueAndSendNow(ref, text, match) {
      const done = o.maestro.flow("send-now", { TEXT: text, MATCH: match });
      return done.then((r) => { if (!r.ok) throw new Error(`Maestro flow send-now failed for ${ref.agentId}`); });
    },
    outbox() {
      return [...outbox.values()].map(({ id, state, attempts, error }) => ({ id, state, attempts, ...(error ? { error } : {}) }));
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
    /** The link calls this so journeys see "down"/"up" as the app's transport does. */
    linkChanged(state) {
      for (const l of statusListeners) l(state);
    },
    async chatStatus(ref) {
      const r = await c.fetchAgent(ref.agentId);
      return r?.agent?.status ?? "unknown";
    },
    networkRegained() {
      // The simulator shares the Mac's network, so the app's network monitor sees no change when the
      // proxy blacks out: there is no OS event to deliver. The app must recover on its own.
    },
    /** The assistant text on screen (latest poll), in screen order: lines that carry numbered words. */
    visibleText(ref) {
      if (openRef?.agentId !== ref.agentId) return "";
      return screen.texts.map((t) => t.text).filter((t) => /\bw\d+\b/.test(t)).join(" ");
    },
    async transcript(ref) {
      const page = await c.fetchAgentTimeline(ref.agentId, { direction: "tail", limit: 200, projection: "projected" });
      return (page.entries ?? [])
        .map((e) => e.item)
        .filter((i) => i?.type === "user_message" || i?.type === "assistant_message")
        .map((i) => ({ role: i.type === "user_message" ? "user" : "assistant", text: i.text }));
    },
    async close() {
      await stopPolling();
      await o.maestro.idle();
      openRef = null;
      outbox.clear();
    },

    // Layer extras (not part of the journey interface)
    idle: () => o.maestro.idle(),
    refreshScreen,
    /** Reads the screen until two reads in a row agree (the app has rendered what the daemon sent). */
    async settle(maxReads = 4) {
      if (!openRef) return;
      let prev = (await refreshScreen()).texts.map((t) => t.text).join("\n");
      for (let i = 1; i < maxReads; i += 1) {
        const cur = (await refreshScreen()).texts.map((t) => t.text).join("\n");
        if (cur === prev) return;
        prev = cur;
      }
    },
    stopPolling,
    get screen() { return screen; },
    markPaired() { paired = true; },
  };
  return assertDriver(driver);
}

/** Journeys' clock helpers for the simulator: queued taps and typing count as the person's time, so
 * deadlines start when the app has done what the journey asked, not when the journey asked. */
export function simClock() {
  return {
    now,
    async waitFor(cond, timeoutMs, what, driver) {
      if (driver) await driver.idle();
      const t0 = now();
      while (!(await cond())) {
        if (now() - t0 > timeoutMs) throw new Error(`timed out after ${timeoutMs} ms waiting for: ${what}`);
        await sleep(100);
      }
      // The journey reads the screen next: make it the screen as it is now, settled.
      if (driver) await driver.settle();
    },
    async sleepUntil(t, driver) {
      const before = now();
      if (driver) await driver.idle();
      const d = t + (now() - before) - now();
      if (d > 0) await sleep(d);
    },
  };
}
