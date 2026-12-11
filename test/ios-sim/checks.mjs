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
// ctx: { driver, link, simctl, appId, snap(name) -> { texts, ocr }, waitFor, now, runId, groupUrl, homeUrl, maestro, daemonHome, botsHomeUrl }
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { ARCHIVED_BOT, BOT_REPLY, GROUP, USER_TEXT } from "./fixtures/group-chat.mjs";
import { CHAT_ID, DEEP_TEXT, QUERY } from "./fixtures/chat-search.mjs";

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
  async run({ driver, link, simctl, appId, waitFor, snap, maestro, chatUrl, runId }) {
    const failures = [];
    const prompt = `R10 cold start prompt ${runId}`;
    const draft = `R10 draft survives ${runId}`;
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
    const s1 = await snap("r10-cold-offline");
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
    const s2 = await snap("r10-draft-restored");
    // The draft can wrap over two lines: match on all drawn text joined, spaces collapsed.
    const drawn2 = [...s2.texts.map((x) => x.text), ...(s2.ocr?.lines ?? []).map((l) => l.text)].join(" ").replace(/\s+/g, " ");
    const restored = { ok: drawn2.includes(draft) };
    if (!restored.ok) failures.push("draft: not restored in the composer after the app was killed");

    // Send it offline: it waits in the outbox, then drains once when the link returns.
    await maestro.flow("send", {});
    await driver.idle();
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
    await snap("r10-drained");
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
    return { failures, metrics: { shown: shown.ok }, screens: ["chat-search-history"] };
  },
};

export const CHECKS = [steerOrder, phoneStore, mermaid, groupChat, usageSheetKeyboard, homeSheets, reconnectTiming, chatSearchHistory];
