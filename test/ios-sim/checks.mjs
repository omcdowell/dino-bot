// Release checks the journeys do not cover, each on the real app in the simulator:
//   steer-order  fix/steer-order: a steer ("Send now" on a queued message) folded at the next tool
//                result shows after the tool call, not in the middle of the reply that was streaming
//   phone-store  R10: an offline cold start shows the chat from phone.sqlite; a draft survives an
//                app kill; a message sent offline drains once when the link returns
//   mermaid      R6's bundle: the app boots and a mermaid block renders as a diagram (its labels are
//                drawn and its source is not shown as a code block)
//   group-chat   fix/groupchat-blank: a group opened by link shows its messages and the composer
//                under header D (it showed the header only: no messages, composer or error); with a
//                draft, the composer has Send now and no Assign toggle (GD1 S5)
//   home-sheets  fix/archived-sheet-stack: after home -> group -> Back twice, each of the home's "⋯"
//                sheets (Archived, New bot, New group chat) opens once (one per mounted home, stacked)
//   usage-sheet-keyboard  a sheet opened from the composer with the keyboard up is not covered by
//                the keyboard (the context window sheet's body is drawn), and the draft survives
//   reconnect-timing  fix/reconnect-timing: the app sent to the back while its socket is cut, then
//                brought to the front, writes one record with every phase to the daemon's JSONL
//   chat-search-history  fix/chat-search-history: search on the phone finds an archived Claude Code
//                bot chat by words said 1,200 log entries ago (it found such a chat by title only)
//   chat-search-drop  fix/chat-search-real (CS5): the connection drops while a search is out (its
//                reply is lost); once the app is back the search finishes and finds the archived bot chat
//                by words said on an early day of a real-sized log, as one row (the app showed "No
//                matches" until the query was typed again; the bot's other-engine chat repeated the hit)
//   dictation-restart  fix/dictation-restart-gap (DR1): right after Stop, while the clip still
//                transcribes (the link held), the overlay has a mic and a press starts a new
//                recording (it showed only a spinner until the text came back). The daemon is restarted with local
//                speech on for this check only (--models); every other check runs with dictation off.
//   group-dictation-restart  fix/dictation-restart-2 (DR2): the same on a group chat (bots plugin):
//                the group composer's mic records, and after Stop its overlay has the mic too.
//                DR4 (fix/dictation-press-reconnect), both dictation checks: the first press on the
//                mic lands while the app reconnects (link held, socket reset) and must record.
//   composer-overlap  fix/composer-chip-look, CO3: a bot chat's composer has the bots plugin's one
//                engine and model menu, drawn as the app's own model chip (glyph, short model name,
//                muted thinking level, as in v0.1.22): present, chip-sized, clear of the ring and the
//                mic in light and dark, no taller a composer than a plain chat's, and one tap opens
//                the menu; and a chat's last message ends above the composer when at the bottom
// ctx: { driver, link, simctl, appId, snap(name) -> { texts, ocr }, waitFor, now, runId, groupUrl, homeUrl, maestro, daemonHome, botsHomeUrl,
//        shotsDir, restartDaemon(env), modelsDir }
import { closeSync, copyFileSync, existsSync, openSync, readdirSync, readFileSync, readSync, statSync } from "node:fs";
import { join } from "node:path";
import { ARCHIVED_BOT, BOT_REPLY, GROUP, USER_TEXT } from "./fixtures/group-chat.mjs";
import { AGY_CHAT_ID, CHAT_ID, DEEP_TEXT, DROP_QUERY, DROP_TEXT, QUERY } from "./fixtures/chat-search.mjs";
import { BOT_CHAT_ID } from "./fixtures/bot-chat.mjs";
import { parseBounds } from "./lib/text-check.mjs";
import { todayAt } from "./lib/daemon-clock.mjs";

const STEER_PROMPT = "Start the task";
const STEER_TEXT = "Steer also check tests";

function yOf(texts, re) {
  const hit = texts.find((t) => re.test(t.text));
  return hit ? hit.y : null;
}

export const steerOrder = {
  id: "steer-order",
  title: "a steer taken at the next tool result shows after the tool call",
  async run({ driver, waitFor, snap }) {
    const failures = [];
    const ref = await driver.createChat({ title: "Steer order", provider: "ios-sim-steer" });
    await driver.openChat(ref);
    // No screen polls here: each is a Maestro run, and the steer's taps would queue behind them
    // until the first reply had finished. The screen is read once, at the end.
    await driver.stopPolling();
    let firstDelta = false;
    let steerRow = false;
    const off = driver.onEvent(ref, (e) => {
      if (e.kind === "delta") firstDelta = true;
      if (e.kind === "user" && e.text === STEER_TEXT) steerRow = true;
    });
    driver.compose(ref, STEER_PROMPT);
    // A plain wait: the simulator's waitFor settles the screen afterwards (a Maestro run of several
    // seconds), and the steer must be typed while the first reply still streams.
    for (const t0 = Date.now(); !firstDelta; await new Promise((r) => setTimeout(r, 100))) {
      if (Date.now() - t0 > 90_000) throw new Error("timed out after 90000 ms waiting for: the fixture turn streams");
    }
    // The fixture's first reply streams for about 60 s: the steer is typed and sent while it streams,
    // so without the fix its row would land above the tool call. A plain Send queues it (ruling of
    // 10 Dec: steering is never the default); "Send now" on the queued bubble steers it.
    // One Maestro run for both: two runs cost the time the steer must land in.
    const sentNow = driver.queueAndSendNow(ref, STEER_TEXT, `^${STEER_TEXT}$`).catch((e) => failures.push(e.message));
    const closed = async () => (await driver.transcript(ref)).some((m) => /^Steer taken after the tool call/.test(m.text));
    try {
      await waitFor(async () => steerRow && (await driver.chatStatus(ref)) === "idle" && (await closed()), 120_000, "the steer row is recorded and the turn ends");
    } catch (e) {
      failures.push(`${e.message}; steer row event ${steerRow}, status ${await driver.chatStatus(ref)}`);
    }
    await sentNow;
    off();
    const t = await driver.transcript(ref);
    const order = t.map((m) => m.text);
    if (failures.length) failures.push(`daemon transcript: ${JSON.stringify(t.map((m) => `${m.role}: ${m.text}`.slice(0, 80)))}`);
    const iFirst = order.findIndex((x) => /^Reading the project/.test(x));
    const iSteer = order.indexOf(STEER_TEXT);
    const iLast = order.findIndex((x) => /^Steer taken after the tool call/.test(x));
    // Without the fix the row lands at admission and splits the streaming reply: the rest of the
    // first reply then sits between the steer row and the closing reply.
    if (!(iFirst >= 0 && iFirst < iSteer && iLast === iSteer + 1)) failures.push(`daemon transcript order is wrong: ${JSON.stringify(order)}`);
    await driver.stopPolling();
    const shot = await snap("steer-order");
    const texts = shot.texts;
    const y = {
      firstReply: yOf(texts, /^Reading the project/),
      tool: yOf(texts, /ls -la/),
      steer: yOf(texts, new RegExp(`^${STEER_TEXT}$`)),
      closing: yOf(texts, /^Steer taken after the tool call/),
    };
    const steerRows = texts.filter((x) => x.text === STEER_TEXT).length;
    if (steerRows !== 1) failures.push(`the steer row is on screen ${steerRows} times, not once`);
    if (y.steer == null || y.firstReply == null || y.closing == null) failures.push(`rows missing on screen: ${JSON.stringify(y)}`);
    else {
      if (!(y.firstReply < y.steer)) failures.push(`the steer row (y ${y.steer}) is above the first reply (y ${y.firstReply})`);
      if (!(y.steer < y.closing)) failures.push(`the steer row (y ${y.steer}) is below the closing reply (y ${y.closing})`);
      if (y.tool != null && !(y.tool < y.steer)) failures.push(`the steer row (y ${y.steer}) is above the tool call (y ${y.tool})`);
    }
    return { failures, metrics: { y, transcript: order }, screens: ["steer-order"] };
  },
};

export const phoneStore = {
  id: "phone-store",
  title: "R10: offline cold start shows the last chat; a draft survives a kill; an offline send drains once",
  async run({ driver, link, simctl, appId, waitFor, snap, maestro, chatUrl, runId, useDaemonClock, pluginHome }) {
    const failures = [];
    const prompt = `R10 cold start prompt ${runId}`;
    const draft = `R10 draft survives ${runId}`;
    // The screens show each message's time, which the daemon stamps from its wall clock: on a test
    // clock they are the baseline's 23:28 (the first prompt) and 23:30 (the drained draft), today, on
    // every run (lib/daemon-clock.mjs).
    const clock = await useDaemonClock();
    // The chat header is the back-to-home arrow when a plugin gives the app a mobile home (a run with
    // the bots plugin: every full run), else the menu icon, and the arrow only once the app knows that
    // home. Each screen waits for the header this run's plugins give, so it is the same on every run
    // with the same plugins. The baselines are from a run without the bots plugin (the menu icon); a
    // full run differs from them by the arrow, 773 px, always.
    const headerId = pluginHome ? "back-to-home" : "menu-button";
    // Offline, the connection banner shows once the fault has held 2 s (CONNECTION_FAULT_DEBOUNCE_MS):
    // the offline screens wait for it, else a fast run took them before it and a slow one after.
    const r10Snap = async (name, { offline = false } = {}) => {
      const header = await maestro.flow("wait-id", { ID: headerId, TIMEOUT: "20000" });
      if (!header.ok) failures.push(`${name}: the chat header has no ${headerId} within 20 s`);
      if (offline) {
        const banner = await maestro.flow("wait-id", { ID: "connection-banner", TIMEOUT: "20000" });
        if (!banner.ok) failures.push(`${name}: no connection banner within 20 s offline`);
      }
      return snap(name);
    };
    await clock.set(todayAt(23, 28));
    const ref = await driver.createChat({ title: "Phone store cold start", reply: "Short reply for the phone store check.", intervalMs: 30 });
    await driver.openChat(ref);
    let done = 0;
    const off = driver.onEvent(ref, (e) => { if (e.kind === "done") done += 1; });
    driver.compose(ref, prompt);
    await waitFor(() => done >= 1, 60_000, "the first reply is done");
    await driver.stopPolling();
    await driver.idle();

    // Offline cold start: no connection at all, then the app is killed and started on the chat.
    link.down();
    link.cut();
    await simctl.terminate(appId);
    await simctl.openUrl(chatUrl(ref));
    const cold = await maestro.flow("wait-text", { TEXT: `.*${prompt}.*`, TIMEOUT: "60000" });
    if (!cold.ok) failures.push("offline cold start: the last prompt is not on screen within 60 s");
    const s1 = await r10Snap("r10-cold-offline", { offline: true });
    if (!s1.texts.some((t) => t.text.includes(prompt))) failures.push("offline cold start: the prompt is not in the chat");
    // The chat header shows the workspace, not the chat title: the stored reply is the second proof.
    if (!s1.texts.some((t) => t.text.includes("Short reply for the phone store check"))) failures.push("offline cold start: the stored reply is not in the chat");

    // A draft typed offline survives the app being killed.
    await maestro.flow("type-draft", { TEXT: draft });
    await driver.idle();
    await simctl.terminate(appId);
    await simctl.openUrl(chatUrl(ref));
    await maestro.flow("wait-composer", {});
    // A text field's accessibility label ("Message agent...") can hide its value from the tree, so
    // the screenshot's drawn text counts as well.
    const s2 = await r10Snap("r10-draft-restored", { offline: true });
    // The draft can wrap over two lines: match on all drawn text joined, spaces collapsed.
    const drawn2 = [...s2.texts.map((x) => x.text), ...(s2.ocr?.lines ?? []).map((l) => l.text)].join(" ").replace(/\s+/g, " ");
    const restored = { ok: drawn2.includes(draft) };
    if (!restored.ok) failures.push("draft: not restored in the composer after the app was killed");

    // Send it offline: it waits in the outbox, then drains once when the link returns.
    await maestro.flow("send", {});
    await driver.idle();
    await clock.set(todayAt(23, 30));
    link.up();
    try {
      await waitFor(async () => {
        const t = await driver.transcript(ref);
        return t.some((m) => m.role === "user" && m.text === draft) && done >= 2 && (await driver.chatStatus(ref)) === "idle";
      }, 60_000, "the offline message drains and its reply is done");
    } catch (e) {
      failures.push(String(e.message));
    }
    off();
    const t = await driver.transcript(ref);
    const k = t.filter((m) => m.role === "user" && m.text === draft).length;
    if (k !== 1) failures.push(`the offline message is in the chat ${k} times, not once`);
    await driver.refreshScreen();
    await r10Snap("r10-drained");
    return { failures, metrics: { drafted: restored.ok, coldStart: cold.ok, sentTimes: k }, screens: ["r10-cold-offline", "r10-draft-restored", "r10-drained"] };
  },
};

const MERMAID = ["Here is the plan:", "", "```mermaid", "flowchart TD", "  Alpha --> Bravo", "  Bravo --> Charlie", "```", "", "End of plan."].join("\n");

export const mermaid = {
  id: "mermaid",
  title: "R6 bundle: the app boots and a mermaid block renders as a diagram",
  async run({ driver, waitFor, snap, maestro }) {
    const failures = [];
    const ref = await driver.createChat({ title: "Mermaid", reply: MERMAID, intervalMs: 20 });
    await driver.openChat(ref);
    let done = false;
    const off = driver.onEvent(ref, (e) => { if (e.kind === "done") done = true; });
    driver.compose(ref, "Draw the plan");
    await waitFor(() => done, 60_000, "the diagram reply is done");
    off();
    await driver.stopPolling();
    // The diagram renders in a web view after the reply settles; wait for its labels.
    const shown = await maestro.flow("wait-text", { TEXT: ".*End of plan.*", TIMEOUT: "30000" });
    if (!shown.ok) failures.push("the reply after the diagram is not on screen");
    // Native shows the source block until the web view has drawn the diagram; give it time.
    await maestro.flow("wait-gone", { TEXT: ".*flowchart TD.*", TIMEOUT: "30000" });
    const s = await snap("r6-mermaid");
    const drawn = [...s.texts.map((t) => t.text), ...(s.ocr?.lines ?? []).map((l) => l.text)].join("\n");
    for (const label of ["Alpha", "Bravo", "Charlie"]) if (!new RegExp(`\\b${label}\\b`).test(drawn)) failures.push(`diagram label ${label} is not drawn`);
    // The fallback shows the source as a code block: its arrows and header would be on screen.
    if (/-->|flowchart TD/.test(drawn)) failures.push("the mermaid source is shown (render failed and fell back to the code block)");
    return { failures, metrics: { labelsFound: ["Alpha", "Bravo", "Charlie"].filter((l) => drawn.includes(l)) }, screens: ["r6-mermaid"] };
  },
};

export const groupChat = {
  id: "group-chat",
  title: "a group opened by link shows its messages and the composer, or an error with Retry",
  async run({ simctl, snap, maestro, groupUrl }) {
    const failures = [];
    if (!groupUrl) return { failures: ["the bots plugin is not installed in the source tree (plugins/bots pnpm install)"], metrics: {}, screens: [] };
    await simctl.openUrl(groupUrl);
    const shown = await maestro.flow("wait-text", { TEXT: ".*Testing the group.*", TIMEOUT: "30000" });
    if (!shown.ok) failures.push("the group's first message is not on screen within 30 s");
    const s = await snap("group-chat");
    const drawn = [...s.texts.map((t) => t.text), ...(s.ocr?.lines ?? []).map((l) => l.text)].join(" ").replace(/\s+/g, " ");
    if (!drawn.includes(USER_TEXT.slice(0, 20))) failures.push("the user message is not drawn");
    // The reply goes through the host's Markdown (inline code); its words are drawn either way.
    if (!drawn.includes(BOT_REPLY.split("`")[0].trim())) failures.push("the bot reply is not drawn");
    if (!/Alpha is now the lead/.test(drawn)) failures.push("the system lines are not drawn");
    const ids = JSON.stringify(s.tree);
    if (!ids.includes("group-composer-send") && !ids.includes("group-composer-mic")) failures.push("no composer on the group screen");
    if (/Plugin failed|went wrong/.test(drawn)) failures.push(`the screen shows an error: ${drawn.slice(0, 200)}`);
    // GD1 S5: with a draft, the composer offers Send and Send now; the Assign toggle is gone.
    await maestro.flow("type-group-draft", { TEXT: "@bravo can you check" });
    const typed = await maestro.flow("wait-text", { TEXT: "Send now", TIMEOUT: "15000" });
    const d = await snap("group-chat-draft");
    const draftIds = JSON.stringify(d.tree);
    if (!typed.ok || !draftIds.includes("group-composer-send-now")) failures.push("no Send now in the group composer with a draft");
    if (draftIds.includes("group-composer-assign") || /\bAssign\b/.test(drawnText(d))) failures.push("the Assign toggle is still drawn");
    return { failures, metrics: { shown: shown.ok }, screens: ["group-chat", "group-chat-draft"] };
  },
};

/** Every line of text on a screen, from the tree and the OCR, spaces collapsed. */
function drawnText(shot) {
  return [...shot.texts.map((x) => x.text), ...(shot.ocr?.lines ?? []).map((l) => l.text)].join(" ").replace(/\s+/g, " ");
}

export const usageSheetKeyboard = {
  id: "usage-sheet-keyboard",
  title: "a sheet opened from the composer with the keyboard up is drawn above it; the draft stays",
  async run({ driver, snap, maestro, runId }) {
    const failures = [];
    const draft = `Usage sheet draft ${runId}`;
    const ref = await driver.createChat({ title: "Usage sheet", reply: "Short reply for the usage sheet check.", intervalMs: 20 });
    await driver.openChat(ref);
    await driver.stopPolling();
    await maestro.flow("wait-composer", {});
    // Typing leaves the composer focused and the keyboard up, as when the meter is tapped mid-draft.
    await maestro.flow("type-draft", { TEXT: draft });
    const opened = await maestro.flow("open-usage-sheet", {});
    if (!opened.ok) failures.push("the context window meter could not be tapped");
    await maestro.flow("wait-text", { TEXT: "Context window", TIMEOUT: "15000" });
    // The tree lists the sheet's body even under the keyboard: only the OCR proves it is drawn.
    const s1 = await snap("usage-sheet-keyboard");
    const ocr = (s1.ocr?.lines ?? []).map((l) => l.text).join(" ");
    if (!/No context data|% used/.test(ocr)) failures.push(`the sheet's body is not drawn (covered by the keyboard?); OCR: ${ocr.slice(0, 300)}`);
    await maestro.flow("close-sheet", {});
    await maestro.flow("wait-composer", {});
    const s2 = await snap("usage-sheet-draft");
    if (!drawnText(s2).includes(draft)) failures.push("the draft is not in the composer after the sheet closed");
    return { failures, metrics: { bodyDrawn: /No context data|% used/.test(ocr) }, screens: ["usage-sheet-keyboard", "usage-sheet-draft"] };
  },
};

/**
 * How many Archived sheets the OCR of a screen shows: each sheet draws its own "Archived" title and
 * its own row for the archived bot. Pure, so the counting is tested without a simulator.
 */
export function countArchivedSheets(ocrLines, botName) {
  const titles = ocrLines.filter((l) => /^Archived$/.test(l.text.trim())).length;
  const rows = ocrLines.filter((l) => l.text.trim() === botName).length;
  return { titles, rows };
}

/** The home "⋯" menu's plugin entries and the title their sheet draws. */
export const HOME_SHEETS = [
  { id: "archived", item: "^Archived$", title: /^Archived$/ },
  { id: "new-bot", item: "^New bot$", title: /^New bot$/ },
  { id: "new-group", item: "^New group chat$", title: /^New group chat$/ },
];

/** Whether a sheet title is among the OCR lines. */
export function showsTitle(ocrLines, title) {
  return ocrLines.some((l) => title.test(l.text.trim()));
}

export const homeSheets = {
  id: "home-sheets",
  title: "after home -> group -> Back twice, each \"⋯\" sheet (Archived, New bot, New group chat) opens once",
  async run({ simctl, snap, maestro, homeUrl }) {
    const failures = [];
    const metrics = {};
    const screens = [];
    if (!homeUrl) return { failures: ["the bots plugin is not installed in the source tree (plugins/bots pnpm install)"], metrics, screens };
    await simctl.openUrl(homeUrl);
    // Each round trip used to leave one more home mounted under the visible one (Back reused the
    // group's route for the home), and every mounted home opened its own sheet.
    let trips = 0;
    for (let i = 0; i < 2; i++) {
      const r = await maestro.flow("home-group-round-trip", { GROUP_ID: GROUP.id, TEXT: ".*Testing the group.*" });
      if (!r.ok) { failures.push(`home -> group -> Back round trip ${i + 1} failed (see its flow log)`); break; }
      trips++;
    }
    metrics.trips = trips;
    for (const sheet of HOME_SHEETS) {
      const opened = await maestro.flow("open-home-menu-item", { ITEM: sheet.item });
      if (!opened.ok) { failures.push(`the home's "⋯" menu or its ${sheet.id} entry could not be tapped`); continue; }
      // The sheet's body is drawn through a portal the accessibility tree does not list: read it by OCR.
      const first = await snap(`home-sheet-${sheet.id}`);
      screens.push(`home-sheet-${sheet.id}`);
      if (!first.ocr) { failures.push(`${sheet.id}: no OCR for the screen (the count needs it)`); continue; }
      if (sheet.id === "archived") {
        const { titles, rows } = countArchivedSheets(first.ocr.lines ?? [], ARCHIVED_BOT.name);
        metrics.archivedTitles = titles;
        metrics.archivedRows = rows;
        if (rows !== 1) failures.push(`archived: the archived bot ${ARCHIVED_BOT.name} is drawn ${rows} times, want 1`);
      }
      // Identical sheets stacked exactly on top of each other draw one title: count them by closing
      // the top one until the title is gone.
      let ocr = first.ocr.lines ?? [];
      let sheets = 0;
      while (showsTitle(ocr, sheet.title) && sheets < 6) {
        await maestro.flow("close-sheet", {});
        sheets++;
        const name = `home-sheet-${sheet.id}-closed-${sheets}`;
        ocr = (await snap(name)).ocr?.lines ?? [];
        screens.push(name);
      }
      metrics[`${sheet.id}Sheets`] = sheets;
      if (sheets !== 1) failures.push(`${sheet.id}: ${sheets} sheets stacked, want 1`);
    }
    return { failures, metrics, screens };
  },
};

const RECONNECT_PHASES = ["attempt", "ws", "e2ee", "hello", "data", "ui"];

function readReconnectRecords(daemonHome) {
  const file = join(daemonHome, "diagnostics", "reconnect-timing.jsonl");
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8").split("\n").filter(Boolean).map((line) => {
    try { return JSON.parse(line); } catch { return null; }
  }).filter(Boolean);
}

export const reconnectTiming = {
  id: "reconnect-timing",
  title: "fix/reconnect-timing: a background→foreground reconnect writes one full record to the daemon",
  async run({ driver, link, simctl, appId, waitFor, snap, daemonHome }) {
    const failures = [];
    const ref = await driver.createChat({ title: "Reconnect timing", reply: "Reply for the reconnect timing check.", intervalMs: 20 });
    await driver.openChat(ref);
    await driver.stopPolling();
    await driver.idle();
    // The launch record reaches the daemon first: the upload path works before the reconnect.
    try {
      await waitFor(() => readReconnectRecords(daemonHome).some((r) => r.trigger === "launch"), 60_000, "the launch record is on the daemon");
    } catch (e) {
      failures.push(String(e.message));
    }
    const before = new Set(readReconnectRecords(daemonHome).map((r) => r.id));
    // To the back (another app in front), the socket cut while it is there, then back to the front.
    await simctl.launch("com.apple.Preferences");
    link.cut();
    await simctl.launch(appId);
    let record = null;
    try {
      await waitFor(() => {
        record = readReconnectRecords(daemonHome).find((r) => !before.has(r.id) && (r.trigger === "foreground" || r.trigger === "drop") && r.outcome === "ok") ?? null;
        return record !== null;
      }, 90_000, "a foreground reconnect record is on the daemon");
    } catch (e) {
      failures.push(String(e.message));
    }
    await snap("reconnect-timing-front");
    if (record) {
      const missing = RECONNECT_PHASES.filter((p) => typeof record.ph?.[p] !== "number");
      if (missing.length) failures.push(`the record lacks phases: ${missing.join(", ")}`);
      const values = RECONNECT_PHASES.map((p) => record.ph?.[p]).filter((v) => typeof v === "number");
      if (values.some((v, i) => i > 0 && v < values[i - 1])) failures.push(`phases out of order: ${JSON.stringify(record.ph)}`);
      for (const k of ["id", "at", "transport", "app"]) if (record[k] == null) failures.push(`the record lacks ${k}`);
    }
    const all = readReconnectRecords(daemonHome).filter((r) => !before.has(r.id));
    return { failures, metrics: { record, newRecords: all.map((r) => ({ trigger: r.trigger, outcome: r.outcome, ph: r.ph })) }, screens: ["reconnect-timing-front"] };
  },
};

export const chatSearchHistory = {
  id: "chat-search-history",
  title: "search finds an archived bot chat by a message deep in the bot's history",
  async run({ simctl, snap, maestro, botsHomeUrl }) {
    const failures = [];
    if (!botsHomeUrl) return { failures: ["the bots plugin is not installed in the source tree (plugins/bots pnpm install)"], metrics: {}, screens: [] };
    await simctl.openUrl(botsHomeUrl);
    const typed = await maestro.flow("open-chat-search", { TEXT: QUERY });
    if (!typed.ok) failures.push("search could not be opened from the home menu");
    // The app asks the daemon after a short pause; the hit shows the matching message as its line.
    // Wait on words of the message that the query does not have: the search box shows the query.
    const shown = await maestro.flow("wait-text", { TEXT: ".*for the bear.*", TIMEOUT: "30000" });
    if (!shown.ok) failures.push(`no hit for "${QUERY}" within 30 s (the archived chat is found by title only?)`);
    const s = await snap("chat-search-history");
    const ids = JSON.stringify(s.tree);
    if (!ids.includes(`command-center-chat-row-`) || !ids.includes(`:${CHAT_ID}`)) failures.push("the archived bot chat is not among the results");
    if (!ids.includes("command-center-chat-archived")) failures.push("the hit is not marked archived");
    if (!drawnText(s).includes(DEEP_TEXT.slice(0, 30))) failures.push("the matching message is not drawn as the hit's line");
    const closed = await maestro.flow("close-chat-search", {});
    if (!closed.ok) failures.push("command center search sheet did not close after check");
    return { failures, metrics: { shown: shown.ok }, screens: ["chat-search-history"] };
  },
};

export const chatSearchDrop = {
  id: "chat-search-drop",
  title: "a search whose reply a dropped connection lost finishes once the app is back",
  async run({ simctl, snap, maestro, botsHomeUrl, link, waitFor }) {
    const failures = [];
    if (!botsHomeUrl) return { failures: ["the bots plugin is not installed in the source tree (plugins/bots pnpm install)"], metrics: {}, screens: [] };
    await simctl.openUrl(botsHomeUrl);
    const home = await maestro.flow("wait-id", { ID: "home-menu-trigger", TIMEOUT: "30000" });
    if (!home.ok) failures.push("the bots home did not open");
    // The link goes dark before the query is typed, so the search's request is held on its way, then
    // the socket is reset: the request in flight fails, as on 14 Dec when the daemon's reply met a
    // closing socket. The app reconnects only once the link is up again.
    link.down();
    let metrics = {};
    try {
      const typed = await maestro.flow("open-chat-search", { TEXT: DROP_QUERY });
      if (!typed.ok) failures.push("search could not be opened from the home menu");
      link.cut();
      await waitFor(() => link.held > 0, 60_000, "the app is reconnecting");
      // While the link is down: the search is still under way (a spinner), not "No matches".
      const during = await snap("chat-search-drop-cut");
      metrics.duringNoMatches = drawnText(during).includes("No matches");
      metrics.duringLoading = JSON.stringify(during.tree).includes("command-center-chat-search-loading");
      if (metrics.duringNoMatches) failures.push(`"No matches" shown while the search waits for the connection`);
    } finally {
      link.up();
    }
    const shown = await maestro.flow("wait-text", { TEXT: ".*by the north gate.*", TIMEOUT: "60000" });
    if (!shown.ok) failures.push(`no hit for "${DROP_QUERY}" within 60 s of the app reconnecting (the lost search was never asked again?)`);
    const s = await snap("chat-search-drop");
    const ids = JSON.stringify(s.tree);
    if (!ids.includes(`:${CHAT_ID}`)) failures.push("the archived bot chat is not among the results");
    if (ids.includes(`:${AGY_CHAT_ID}`)) failures.push("the bot's other-engine chat repeats the same hit from the same log");
    if (!drawnText(s).includes(DROP_TEXT.slice(0, 30))) failures.push("the matching message is not drawn as the hit's line");
    if (drawnText(s).includes("No matches")) failures.push(`"No matches" is shown with the hit`);
    const closed = await maestro.flow("close-chat-search", {});
    if (!closed.ok) failures.push("command center search sheet did not close after check");
    return { failures, metrics: { ...metrics, shown: shown.ok }, screens: ["chat-search-drop-cut", "chat-search-drop"] };
  },
};

export const DICTATION_STT_MODEL = "parakeet-tdt-0.6b-v2-int8";
const DICTATION_MODEL_DIR = "sherpa-onnx-nemo-parakeet-tdt-0.6b-v2-int8";

/** The newest file of that name under a folder (Maestro writes screenshots under its own dated folders). */
function findFile(dir, name) {
  const hits = readdirSync(dir, { recursive: true }).filter((f) => String(f).split("/").at(-1) === name).map(String).sort();
  return hits.length ? join(dir, hits.at(-1)) : null;
}

/** The daemon variables that turn dictation on with local speech from a models folder. */
export function dictationEnv(modelsDir) {
  return {
    PASEO_DICTATION_ENABLED: "1",
    PASEO_DICTATION_STT_PROVIDER: "local",
    PASEO_DICTATION_LOCAL_STT_MODEL: DICTATION_STT_MODEL,
    PASEO_LOCAL_MODELS_DIR: modelsDir,
    // The dictation stream manager logs a resume at debug: the check reads it from daemon.log.
    PASEO_LOG_CONSOLE_LEVEL: "debug",
  };
}

/** What a daemon log wrote from a byte offset on (the daemon appends across restarts). */
function readLogFrom(path, from) {
  if (!path || !existsSync(path)) return "";
  const size = statSync(path).size;
  if (size <= from) return "";
  const buf = Buffer.alloc(size - from);
  const fd = openSync(path, "r");
  try { readSync(fd, buf, 0, buf.length, from); } finally { closeSync(fd); }
  return buf.toString("utf8");
}

/** Daemon log lines for a dictation picked up again under its own id after a dropped socket. */
export function countDictationResumes(log) {
  return (log.match(/Dictation stream resumed|Dictation resumed after its transcript was sent/g) ?? []).length;
}

/** App log lines for a dictation that failed: the shown clip, or an earlier one finishing behind it. */
export function dictationFailuresInDeviceLog(log) {
  // Logged as `'[useDictation] Failed to complete dictation', [Error: <msg>]` or, for an error
  // with fields, `..., { [DictationNoSpeechError: <msg>] name: ... }`.
  return [...log.matchAll(/\[useDictation\] (?:Failed to complete dictation|Earlier dictation failed; kept for retry)'?,?[\s{[]*(?:\w*Error: )?([^\]\n]*)/g)].map((m) => m[1].trim());
}

/**
 * DR3: how the stopped clips ended once the link was back. `shown` is the drawn text of the
 * outcome screen, `outcomeShown` whether any outcome appeared, `resumes` the daemon's resume
 * lines, `appFailures` the failed finishes in the app's log since the check began. The simulator
 * records silence, so "No speech was heard" (shown as "Dictation failed: No speech ...") is the
 * expected end; any other failure is not. The app's log catches a failure the screen no longer
 * shows (before DR3 the vault retried after the reconnect and ended at "No speech" as well).
 */
export function judgeDictationOutcome({ shown, outcomeShown, resumes, appFailures = [] }) {
  const failures = [];
  const failed = /Timed out waiting for dictation stream delivery|Dictation failed: (?!No speech)[^.]*/.exec(shown);
  if (failed) failures.push(`a stopped clip failed across the reconnect ("${failed[0].trim()}")`);
  else if (!outcomeShown) failures.push("no dictation outcome on screen within 60 s of the link coming back");
  const lost = appFailures.filter((m) => !/^No speech was heard/.test(m));
  if (lost.length) failures.push(`the app failed ${lost.length} dictation finish(es): ${[...new Set(lost)].join("; ")}`);
  if (resumes === 0) failures.push("the daemon resumed no dictation stream: the stopped clip was not finished under its own id");
  return failures;
}

/**
 * Stop the recording on screen and press the overlay's mic at once, with the link held from Stop
 * on: the clip's finish cannot reach the daemon, so it stays "transcribing" (spinner) for as long
 * as the flow needs, as on a slow link or a daemon slow to answer (a cold speech worker held the
 * start ack 7-20 s). The mic must be usable meanwhile (DR1, DR2).
 * DR3: the flow then waits until the app shows "Reconnecting to host" (its liveness check gave up
 * on the held socket, as in the v0.1.25 dry run), and Stop and the mic must still work. Then the
 * link comes back: the stopped clips must finish (silence: "No speech was heard"), not fail with
 * the drain timeout, and the daemon must resume the first one under its own dictation id.
 * `prefix` names the flow and its screenshots.
 */
async function stopAndRestart({ maestro, snap, link, shotsDir, daemonLog, deviceLog, waitFor }, prefix) {
  const failures = [];
  const logFrom = daemonLog && existsSync(daemonLog) ? statSync(daemonLog).size : 0;
  const deviceFrom = deviceLog && existsSync(deviceLog) ? statSync(deviceLog).size : 0;
  link.down();
  let again;
  let stuck = null;
  try {
    again = await maestro.flow(`${prefix}-stop-and-restart`, { MIC_TIMEOUT: "3000", RECONNECT_TIMEOUT: "40000" });
    if (!again.ok) {
      // The overlay where the flow stopped (link still held).
      stuck = await snap(`${prefix}-stuck`);
    }
  } finally {
    link.up();
  }
  const outcomeFlow = await maestro.flow("dictation-outcome", { TIMEOUT: "60000" });
  const outcome = await snap(`${prefix}-outcome`);
  let resumes = 0;
  try {
    await waitFor(() => (resumes = countDictationResumes(readLogFrom(daemonLog, logFrom))) > 0, 30_000, "the daemon logs a resumed dictation");
  } catch {
    // Judged below.
  }

  const screens = [];
  for (const name of [`${prefix}-stopped`, `${prefix}-recording-again`, `${prefix}-reconnecting`, `${prefix}-recording-offline`]) {
    const png = findFile(join(shotsDir, "..", "maestro"), `${name}.png`);
    if (png) { copyFileSync(png, join(shotsDir, `${name}.png`)); screens.push(`${name}.png`); }
  }
  if (!screens.includes(`${prefix}-stopped.png`)) failures.push("no screenshot right after Stop");
  const metrics = { restartedWhileTranscribing: screens.includes(`${prefix}-recording-again.png`), reconnectShown: screens.includes(`${prefix}-reconnecting.png`), restartedMidReconnect: again.ok, resumes };
  if (!again.ok) {
    const ids = JSON.stringify(stuck?.tree ?? {});
    metrics.stuck = { micInOverlay: ids.includes("dictation-start-again"), insertShown: /Insert transcription/.test(ids), stillTranscribing: !/Insert transcription|Retry dictation/.test(ids) && /Cancel dictation/.test(ids) };
    // Maestro's step lines tell "no mic" from "a mic that does nothing".
    metrics.micPressed = /Tap on id: dictation-start-again\.\.\. COMPLETED/.test(again.out ?? "");
    let what;
    if (!metrics.restartedWhileTranscribing) {
      what = metrics.micPressed
        ? "the mic was pressed right after Stop but no new recording started within 15 s"
        : "no mic in the overlay within 3 s of Stop while the clip transcribes";
    } else if (!metrics.reconnectShown) {
      what = "the app did not show it was reconnecting (\"Reconnecting to host\" / \"Connection timed out\") within 40 s of the link being held";
    } else {
      what = "mid-reconnect, Stop or the overlay's mic did not start a new recording";
    }
    failures.push(`${what} (stuck screen: mic ${metrics.stuck.micInOverlay}, still transcribing ${metrics.stuck.stillTranscribing})`);
    screens.push(`${prefix}-stuck`);
  }
  const appFailures = dictationFailuresInDeviceLog(readLogFrom(deviceLog, deviceFrom));
  metrics.appFailures = appFailures;
  failures.push(...judgeDictationOutcome({ shown: drawnText(outcome), outcomeShown: outcomeFlow.ok, resumes, appFailures }));
  screens.push(`${prefix}-outcome`);
  return { failures, metrics, screens };
}

/**
 * DR4: the first press on the mic lands while the app reconnects, for certain. The train of 14 Dec
 * pressed it by chance during the app's reconnect backoff after the daemon restart, and before DR4
 * the press did nothing (no recording, no message). Here the link is held and the app's socket
 * reset, and the press waits until the app's next connect is held at the proxy: the app is
 * reconnecting, whatever its backoff. The press must record at once; once the link is back the clip
 * must stream (the daemon logs its start), so the rest of the check runs on a clip recorded offline.
 * `recordFlow` taps the mic and waits for the recording overlay.
 */
async function pressMidReconnect({ maestro, snap, link, daemonLog, waitFor }, prefix, recordFlow, { banner = false } = {}) {
  const logFrom = daemonLog && existsSync(daemonLog) ? statSync(daemonLog).size : 0;
  link.down();
  link.cut();
  let recording;
  let shot;
  try {
    try {
      await waitFor(() => link.held > 0, 60_000, "the app tries to reconnect (a connect held at the link)");
    } catch {
      return { failures: ["the app did not try to reconnect within 60 s of its socket being reset"], screens: [] };
    }
    recording = await maestro.flow(recordFlow, {});
    // The agent chat (`banner`): the screen is taken once the app's own outage banner is up, so it
    // shows the same thing on every run (OB1). The banner stays up for the whole outage.
    if (banner && !(await maestro.flow("wait-id", { ID: "connection-banner", TIMEOUT: "20000" })).ok) {
      await snap(`${prefix}-pressed-reconnecting`);
      return { failures: [`no connection banner within 20 s of the link going down (${prefix})`], screens: [`${prefix}-pressed-reconnecting`] };
    }
    shot = await snap(`${prefix}-pressed-reconnecting`);
  } finally {
    link.up();
  }
  if (banner) {
    const problems = outageIndicatorProblems(shot.tree);
    if (problems.length) return { failures: problems.map((p) => `${prefix}-pressed-reconnecting: ${p}`), screens: [`${prefix}-pressed-reconnecting`] };
  }
  if (!recording.ok) {
    return { failures: [`a press on the mic while the app reconnected started no recording (${prefix})`], screens: [`${prefix}-pressed-reconnecting`] };
  }
  try {
    await waitFor(() => /Dictation stream started/.test(readLogFrom(daemonLog, logFrom)), 60_000, "the clip recorded offline streams to the daemon");
  } catch {
    return { failures: ["the clip recorded while the app reconnected never reached the daemon (no stream start within 60 s of the link coming back)"], screens: [`${prefix}-pressed-reconnecting`] };
  }
  return { failures: [], screens: [`${prefix}-pressed-reconnecting`] };
}

function noModels(modelsDir) {
  if (modelsDir && existsSync(join(modelsDir, DICTATION_MODEL_DIR))) return null;
  return { failures: [`no local speech models at ${modelsDir ?? "(no --models)"}: copy ${DICTATION_MODEL_DIR} and silero-vad there`], metrics: {}, screens: [] };
}

export const dictationRestart = {
  id: "dictation-restart",
  title: "right after Stop the dictation overlay has a mic, and a press records again, also mid-reconnect; the stopped clip survives the reconnect",
  async run(ctx) {
    const { driver, maestro, snap, restartDaemon, modelsDir } = ctx;
    const missing = noModels(modelsDir);
    if (missing) return missing;
    // Dictation on for this check only: the daemon restarts with local speech, then back without.
    await restartDaemon(dictationEnv(modelsDir));
    const ref = await driver.createChat({ title: "Dictation restart", reply: "Reply for the dictation check.", intervalMs: 20 });
    await driver.openChat(ref);
    await driver.stopPolling();
    await maestro.flow("wait-composer", {});
    const pressed = await pressMidReconnect(ctx, "dictation", "dictation-record", { banner: true });
    if (pressed.failures.length) return { failures: pressed.failures, metrics: {}, screens: pressed.screens };
    const r = await stopAndRestart(ctx, "dictation");
    return { ...r, screens: [...pressed.screens, ...r.screens] };
  },
};

export const groupDictationRestart = {
  id: "group-dictation-restart",
  title: "in a group chat too, right after Stop the dictation overlay has a mic, and a press records again, also mid-reconnect; the stopped clip survives the reconnect",
  async run(ctx) {
    const { simctl, maestro, snap, restartDaemon, modelsDir, groupUrl } = ctx;
    if (!groupUrl) return { failures: ["the bots plugin is not installed in the source tree (plugins/bots pnpm install)"], metrics: {}, screens: [] };
    const missing = noModels(modelsDir);
    if (missing) return missing;
    await restartDaemon(dictationEnv(modelsDir));
    await simctl.openUrl(groupUrl);
    let shown = await maestro.flow("wait-text", { TEXT: ".*Testing the group.*", TIMEOUT: "30000" });
    if (!shown.ok) {
      // Opened while the app still reconnected to the restarted daemon: the group screen says
      // "Groups are not available on this host (Transport not connected ...)" with a Retry.
      const retried = await maestro.flow("tap-text", { TEXT: "Retry" });
      if (retried.ok) shown = await maestro.flow("wait-text", { TEXT: ".*Testing the group.*", TIMEOUT: "30000" });
    }
    if (!shown.ok) {
      await snap("group-dictation-no-group");
      return { failures: ["the group's first message is not on screen within 30 s"], metrics: {}, screens: ["group-dictation-no-group"] };
    }
    const pressed = await pressMidReconnect(ctx, "group-dictation", "group-dictation-record");
    if (pressed.failures.length) return { failures: pressed.failures, metrics: {}, screens: pressed.screens };
    const r = await stopAndRestart(ctx, "group-dictation");
    return { ...r, screens: [...pressed.screens, ...r.screens] };
  },
};

/** Every element of a Maestro tree with a frame, in points, with its ancestors' ids and its depth-first order. */
function framedNodes(tree) {
  const out = [];
  (function walk(n, ancestors) {
    const a = n?.attributes ?? {};
    const box = parseBounds(a.bounds);
    const node = { id: a["resource-id"] || "", text: String(a.text || a.accessibilityText || "").trim(), box, ancestors, index: out.length };
    if (box && box.x2 > box.x1 && box.y2 > box.y1) out.push(node);
    for (const c of n?.children ?? []) walk(c, box ? [...ancestors, node] : ancestors);
  })(tree, []);
  return out;
}

const inside = (b, outer, slack = 1) => b.x1 >= outer.x1 - slack && b.x2 <= outer.x2 + slack && b.y1 >= outer.y1 - slack && b.y2 <= outer.y2 + slack;
const overlapX = (a, b) => Math.min(a.x2, b.x2) - Math.max(a.x1, b.x1);
const overlapY = (a, b) => Math.min(a.y2, b.y2) - Math.max(a.y1, b.y1);
const fmtBox = (b) => `[${Math.round(b.x1)},${Math.round(b.y1)}][${Math.round(b.x2)},${Math.round(b.y2)}]`;

/**
 * What in the composer's toolbar row is drawn on top of the model menu (`menuId`): every other
 * control in the composer (`message-input-root`) on the menu's row whose frame overlaps it
 * sideways, its own parts and the row's containers aside. Also fails a menu pushed out of the
 * composer, or squeezed under `minWidth` points (the label must stay readable, not vanish).
 * @returns {{ problems: string[], menu: object|null, others: object[] }}
 */
export function composerRowOverlaps(tree, { menuId, minWidth = 60 }) {
  const nodes = framedNodes(tree);
  const root = nodes.find((n) => n.id === "message-input-root");
  const menu = nodes.find((n) => n.id === menuId);
  if (!root) return { problems: ["no composer (message-input-root) on screen"], menu: null, others: [] };
  if (!menu) return { problems: [`no ${menuId} in the composer`], menu: null, others: [] };
  const problems = [];
  if (!inside(menu.box, root.box)) problems.push(`${menuId} ${fmtBox(menu.box)} sticks out of the composer ${fmtBox(root.box)}`);
  if (menu.box.x2 - menu.box.x1 < minWidth) problems.push(`${menuId} is ${Math.round(menu.box.x2 - menu.box.x1)} pt wide, under ${minWidth} pt: its label is not readable`);
  const rowH = menu.box.y2 - menu.box.y1;
  const others = nodes.filter(
    (n) =>
      n !== menu &&
      (n.id || n.text) &&
      !n.ancestors.includes(menu) &&
      !menu.ancestors.includes(n) &&
      // In the composer: under its root, or (iOS's hierarchy is flat there) drawn inside its frame.
      (n.ancestors.includes(root) || inside(n.box, root.box)) &&
      // A control on the menu's row, not the text field above it or a row-wide container.
      overlapY(n.box, menu.box) >= Math.min(rowH, n.box.y2 - n.box.y1) / 2 &&
      n.box.x2 - n.box.x1 < (root.box.x2 - root.box.x1) / 2,
  );
  for (const o of others) {
    const ox = overlapX(o.box, menu.box);
    if (ox > 1) problems.push(`"${o.id || o.text}" ${fmtBox(o.box)} is drawn over ${menuId} ${fmtBox(menu.box)} (${Math.round(ox)} pt)`);
  }
  return { problems, menu: { box: menu.box }, others: others.map((o) => ({ id: o.id, text: o.text, box: o.box })) };
}

/**
 * Whether the chat's last lines end above the composer: each text matching one of `res` must end
 * at or above the composer's top (`message-input-root`), and no scroll-to-bottom button is drawn.
 */
export function lastMessageClearsComposer(tree, res) {
  const nodes = framedNodes(tree);
  const root = nodes.find((n) => n.id === "message-input-root");
  if (!root) return ["no composer (message-input-root) on screen"];
  const problems = [];
  if (nodes.some((n) => n.id === "scroll-to-bottom-button")) problems.push("the scroll-to-bottom button is drawn: the chat is not at its bottom");
  for (const re of res) {
    // The innermost element with the text: a bubble's text, not its row.
    const hits = nodes.filter((n) => re.test(n.text));
    const hit = hits.sort((a, b) => b.ancestors.length - a.ancestors.length)[0];
    if (!hit) problems.push(`no text matching ${re} on screen`);
    else if (hit.box.y2 > root.box.y1 + 1) problems.push(`${re} ends at y ${Math.round(hit.box.y2)}, under the composer's top (y ${Math.round(root.box.y1)})`);
  }
  return problems;
}

/** The bots plugin's engine and model menu in a bot chat's composer, drawn with the app's model chip (CO3). */
export const BOT_CHAT_MENU_ID = "bots-chat-menu";
/** The chip's height bound in points: the app's composer chips are 28 pt (the label the CO2 report had was the row's). */
const CHIP_MAX_HEIGHT = 34;

/**
 * Whether the bot chat's menu is the app's chip: present (composerRowOverlaps), at most
 * CHIP_MAX_HEIGHT points high, saying none of the old long label ("Claude Code · ..."), and
 * the app's own model control not drawn beside it (one menu).
 */
export function botChipProblems(tree, { menuId = BOT_CHAT_MENU_ID } = {}) {
  const r = composerRowOverlaps(tree, { menuId });
  const problems = [...r.problems];
  if (r.menu) {
    const h = r.menu.box.y2 - r.menu.box.y1;
    if (h > CHIP_MAX_HEIGHT) problems.push(`${menuId} is ${Math.round(h)} pt high, over a chip's ${CHIP_MAX_HEIGHT} pt`);
  }
  const nodes = tree ? framedNodes(tree) : [];
  if (nodes.some((n) => /Claude Code ·/.test(n.text))) problems.push(`the composer spells the engine out ("Claude Code · ..."), not the chip's glyph`);
  if (nodes.some((n) => n.id === "combined-model-selector")) problems.push("the app's own model control is drawn too: two model menus");
  return { problems, menu: r.menu, others: r.others };
}

/** The composer's height (message-input-root) in points, or null when it is not on screen. */
export function composerHeight(tree) {
  const root = tree ? framedNodes(tree).find((n) => n.id === "message-input-root") : null;
  return root ? root.box.y2 - root.box.y1 : null;
}

const OVERLAP_PROMPT_END = "the end of the long prompt";
const OVERLAP_REPLY_END = "the end of the reply";
/** Words of the bots menu's sheet ("Engine and model", its title; Apply and Cancel). */
const MENU_SHEET_TEXT = /^(Engine and model|Apply|Cancel)$/;

export const composerOverlap = {
  id: "composer-overlap",
  title: "a bot chat's one model menu is drawn as the app's chip, clear of the composer's buttons (light and dark), and a tap opens it; the last message ends above the composer",
  async run(ctx) {
    const { driver, observer, simctl, maestro, snap, chatUrl, restartDaemon, modelsDir } = ctx;
    const failures = [];
    const screens = [];
    const metrics = {};
    // The mic is drawn as on a host with dictation (the report's phone had it), when the models are there.
    if (modelsDir && existsSync(join(modelsDir, DICTATION_MODEL_DIR))) await restartDaemon(dictationEnv(modelsDir));
    else metrics.dictation = "off (no local speech models): the row has no mic";

    // 1. The bot chat, in light then dark (the report's phone): the bots menu as the app's chip,
    // nothing on its row drawn over it; then one tap opens the menu.
    let botHeight = null;
    if (!observer) failures.push("no observer in the check's context");
    else {
      const got = await observer.fetchAgent(BOT_CHAT_ID).catch(() => null);
      const workspaceId = got?.agent?.workspaceId;
      if (!workspaceId) failures.push(`the seeded bot chat ${BOT_CHAT_ID} is not on the daemon (bots plugin not installed?)`);
      else {
        await simctl.openUrl(chatUrl({ agentId: BOT_CHAT_ID, workspaceId }));
        const shown = await maestro.flow("wait-composer", {});
        if (!shown.ok) failures.push("the bot chat's composer is not on screen within 60 s");
        await maestro.flow("wait-id", { ID: BOT_CHAT_MENU_ID, TIMEOUT: "20000" });
        for (const mode of ["light", "dark"]) {
          const name = mode === "light" ? "composer-overlap-bot" : "composer-overlap-bot-dark";
          if (mode === "dark") await simctl.appearance("dark");
          try {
            const s = await snap(name);
            screens.push(name);
            const r = botChipProblems(s.tree);
            metrics[mode === "light" ? "botRow" : "botRowDark"] = { menu: r.menu, others: r.others };
            failures.push(...r.problems.map((p) => (mode === "dark" ? `dark: ${p}` : p)));
            if (mode === "light") botHeight = composerHeight(s.tree);
          } finally {
            if (mode === "dark") await simctl.appearance("light");
          }
        }
        // One tap on the chip opens the menu (its sheet is drawn through a portal Maestro's tree
        // may not show: its words are read from the screen too).
        const tapped = await maestro.flow("tap-id", { ID: BOT_CHAT_MENU_ID });
        if (!tapped.ok) failures.push(`could not tap ${BOT_CHAT_MENU_ID}`);
        else {
          const sheet = await maestro.flow("wait-text", { TEXT: "Engine and model", TIMEOUT: "10000" });
          const s = await snap("composer-overlap-bot-menu");
          screens.push("composer-overlap-bot-menu");
          const words = [...(s.texts ?? []), ...(s.ocr?.lines ?? []).map((l) => l.text)].map((t) => String(t).trim());
          if (!sheet.ok && !words.some((t) => MENU_SHEET_TEXT.test(t))) failures.push("one tap on the chip did not open the engine and model menu");
          await maestro.flow("close-sheet", {});
        }
      }
    }

    // 2. A chat at its bottom: the last lines (a long prompt, then a reply) end above the composer.
    // One short line: the screen's text check reads a wrapped paragraph whose middle line fills the
    // width as text cut at its frame edge.
    const reply = `Done, and this is ${OVERLAP_REPLY_END}.`;
    const ref = await driver.createChat({ title: "Composer overlap", reply, intervalMs: 10 });
    await driver.openChat(ref);
    let done = 0;
    const off = driver.onEvent(ref, (e) => { if (e.kind === "done") done += 1; });
    driver.compose(ref, `Make sure it works on the latest version and supports the new persistent features, up to ${OVERLAP_PROMPT_END}`);
    try {
      await ctx.waitFor(() => done >= 1, 90_000, "the reply is done");
    } catch (e) {
      failures.push(e.message);
    }
    off();
    await driver.stopPolling();
    await driver.idle();
    const s2 = await snap("composer-overlap-bottom");
    screens.push("composer-overlap-bottom");
    failures.push(...lastMessageClearsComposer(s2.tree, [new RegExp(OVERLAP_PROMPT_END), new RegExp(OVERLAP_REPLY_END)]));
    // The footer is as high on a bot chat as on a plain one (both empty fields).
    const plainHeight = composerHeight(s2.tree);
    metrics.composerHeight = { bot: botHeight, plain: plainHeight };
    if (botHeight !== null && plainHeight !== null && Math.abs(botHeight - plainHeight) > 1) {
      failures.push(`the bot chat's composer is ${Math.round(botHeight)} pt high, a plain chat's ${Math.round(plainHeight)} pt: the menu changed the footer's height`);
    }
    return { failures, metrics, screens };
  },
};

export const codexPicker = {
  id: "codex-picker",
  title: "the New bot engine picker shows Codex and selecting it switches the pick to optchat-codex",
  async run({ simctl, snap, maestro, homeUrl }) {
    const failures = [];
    const screens = [];
    if (!homeUrl) return { failures: ["the bots plugin is not installed in the source tree (plugins/bots pnpm install)"], metrics: {}, screens };
    await simctl.openUrl(homeUrl);
    const opened = await maestro.flow("open-home-menu-item", { ITEM: "^New bot$" });
    if (!opened.ok) return { failures: ["could not open New bot sheet from home menu"], metrics: {}, screens };
    let shot = await snap("codex-picker-open");
    screens.push("codex-picker-open");
    const findCodex = (s) => (s.ocr?.lines ?? []).find((l) => /^Codex$/i.test(l.text.trim()) && l.box);
    let chip = findCodex(shot);
    for (let i = 0; !chip && i < 3; i++) {
      await maestro.flow("swipe-sheet", {});
      shot = await snap(`codex-picker-scroll-${i + 1}`);
      screens.push(`codex-picker-scroll-${i + 1}`);
      chip = findCodex(shot);
    }
    if (!chip) {
      await maestro.flow("close-sheet", {});
      return { failures: ["Codex chip did not appear in the New bot engine picker"], metrics: { found: false }, screens };
    }
    // If Codex is near the bottom of the viewport, scroll once more so the model picker and note below it are visible too.
    if (chip.box.y > 0.62) {
      await maestro.flow("swipe-sheet", {});
      const centered = await snap("codex-picker-centered");
      screens.push("codex-picker-centered");
      const moved = findCodex(centered);
      if (moved) {
        shot = centered;
        chip = moved;
      }
    }
    const cx = Math.round((chip.box.x + chip.box.w / 2) * 100);
    const cy = Math.round((chip.box.y + chip.box.h / 2) * 100);
    await maestro.flow("tap-point", { POINT: `${cx}%,${cy}%` });
    let after = await snap("codex-picker-selected");
    screens.push("codex-picker-selected");
    let drawn = drawnText(after);
    if (!/Change it later from the chat/.test(drawn)) {
      await maestro.flow("swipe-sheet", {});
      after = await snap("codex-picker-note");
      screens.push("codex-picker-note");
      drawn = `${drawn} ${drawnText(after)}`;
    }
    if (!/Codex/.test(drawn)) failures.push("Codex is not drawn after tapping its chip");
    if (!/Change it later from the chat/.test(drawn)) {
      failures.push(`selecting Codex did not update the picker note (expected "Change it later from the chat's model menu."); got: ${drawn.slice(0, 300)}`);
    }
    // Close with the sheet's Cancel button: the swipes above raise the sheet nearly to the top, where
    // close-sheet's backdrop tap (50%,25%) lands on the sheet and the next check starts on it.
    const cancel = (after.ocr?.lines ?? []).find((l) => /^Cancel$/.test(l.text.trim()) && l.box);
    if (cancel) await maestro.flow("tap-point", { POINT: `${Math.round((cancel.box.x + cancel.box.w / 2) * 100)}%,${Math.round((cancel.box.y + cancel.box.h / 2) * 100)}%` });
    else await maestro.flow("close-sheet", {});
    return { failures, metrics: { found: true, point: `${cx}%,${cy}%` }, screens };
  },
};

/** A raw OS error as the banner showed it before OB1 ("Offline: The operation couldn't be completed. Socket is not connected"). */
const RAW_OUTAGE_TEXT = /Offline:|couldn.t be completed|Socket is not connected|ECONNREFUSED|ENOTFOUND/;

/**
 * One indicator for a host outage (OB1): the connection banner, without the "Reconnecting to host"
 * toast drawn with it, and in plain words, never a raw OS error.
 * @returns {string[]}
 */
export function outageIndicatorProblems(tree) {
  const nodes = framedNodes(tree);
  const banner = nodes.find((n) => n.id === "connection-banner");
  const problems = [];
  if (!banner) problems.push("no connection banner on screen");
  if (nodes.some((n) => n.id === "agent-reconnecting-toast")) problems.push("the reconnecting toast is drawn with the connection banner");
  const words = nodes.filter((n) => n === banner || n.ancestors.includes(banner)).map((n) => n.text).join(" ");
  if (banner && RAW_OUTAGE_TEXT.test(words)) problems.push(`the banner shows a raw error: ${words.slice(0, 200)}`);
  return problems;
}

/** A host name longer than the banner's line: the banner must end it with an ellipsis, not wrap or clip it. */
export const LONG_HOST_NAME = "Build host with a rather long name for the offline banner check";

export const offlineBanner = {
  id: "offline-banner",
  title: "OB1: a long host outage shows one banner in plain words on one line, even with a long host name, and no reconnecting toast with it",
  async run(ctx) {
    const { driver, maestro, simctl, snap, link, waitFor, hostSettingsUrl } = ctx;
    const failures = [];
    const screens = [];
    // The host's name is the phone's own label for it: set a long one on the host's settings page.
    const renamed = await renameHost(ctx, LONG_HOST_NAME);
    if (!renamed.ok) {
      await snap("offline-banner-rename");
      return { failures: [`could not rename the host on ${hostSettingsUrl}`], metrics: {}, screens: ["offline-banner-rename"] };
    }
    const ref = await driver.createChat({ title: "Offline banner", reply: "Reply for the offline banner check.", intervalMs: 20 });
    await driver.openChat(ref);
    await driver.stopPolling();
    await maestro.flow("wait-composer", {});
    link.down();
    link.cut();
    try {
      try {
        await waitFor(() => link.held > 0, 60_000, "the app tries to reconnect (a connect held at the link)");
      } catch {
        failures.push("the app did not try to reconnect within 60 s of its socket being reset");
      }
      if (!failures.length) {
        const up = await maestro.flow("wait-id", { ID: "connection-banner", TIMEOUT: "20000" });
        const shot = await snap("offline-banner-long-host");
        screens.push("offline-banner-long-host");
        if (!up.ok) failures.push("no connection banner within 20 s of the link going down");
        else failures.push(...outageIndicatorProblems(shot.tree));
        const line = framedNodes(shot.tree).find((n) => n.id === "connection-banner-text-one-line");
        if (up.ok && !line) failures.push("the banner's text is not the one-line text (connection-banner-text-one-line)");
      }
    } finally {
      link.up();
    }
    // Back to the name the app had, so later checks and runs see the usual host.
    if (!renamed.was) failures.push("the rename field did not show the host's name, so it is not set back");
    else if (!(await renameHost(ctx, renamed.was)).ok) failures.push(`could not set the host's name back to ${renamed.was}`);
    await simctl.openUrl(ctx.homeUrl ?? hostSettingsUrl);
    return { failures, metrics: { previousName: renamed.was }, screens };
  },
};

/** Renames the host on its settings page; returns the name it had. */
async function renameHost({ maestro, simctl, driver, hostSettingsUrl }, name) {
  await simctl.openUrl(hostSettingsUrl);
  if (!(await maestro.flow("wait-id", { ID: "host-page-label-edit-button", TIMEOUT: "20000" })).ok) return { ok: false, was: null };
  if (!(await maestro.flow("tap-id", { ID: "host-page-label-edit-button" })).ok) return { ok: false, was: null };
  if (!(await maestro.flow("wait-id", { ID: "host-page-rename-modal-input", TIMEOUT: "10000" })).ok) return { ok: false, was: null };
  const screen = await driver.refreshScreen();
  const was = framedNodes(screen.tree).find((n) => n.id === "host-page-rename-modal-input")?.text || null;
  const typed = await maestro.flow("rename-host", { NAME: name });
  return { ok: typed.ok, was };
}

export const CHECKS = [steerOrder, phoneStore, mermaid, groupChat, usageSheetKeyboard, homeSheets, codexPicker, reconnectTiming, chatSearchHistory, chatSearchDrop, dictationRestart, groupDictationRestart, composerOverlap, offlineBanner];
