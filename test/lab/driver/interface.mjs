// The app driver interface. Journeys talk to "the app" only through this, never to Playwright, the
// DaemonClient or a simulator directly, so the same journey runs on every layer:
//   client     driver/client-driver.mjs: the real @getpaseo/client DaemonClient, configured as the
//              phone app configures it (merge gate; runs inside the lab's client container)
//   simulator  (later unit) drives the iOS app on the Mac simulator; same methods, same events
//   web        (optional) drives the web build in a browser
//
// A driver is an object with these methods. Times are performance.now() milliseconds.
//
//   connect()                    cold start: open the socket, load the sidebar (agents, workspaces,
//                                plugins). Resolves when the sidebar is ready.
//   createChat({ title, reply, intervalMs })
//                                a new chat on the mock engine whose every reply streams `reply`,
//                                one word per `intervalMs`. Returns a chat ref (opaque).
//   openChat(ref)                show the chat (subscribe to it and load its tail).
//   compose(ref, text)           what the send button does: the message goes into the outbox with
//                                a client id and is delivered when the host is reachable, retried
//                                with the same id until the daemon acknowledges it. Returns the id.
//   outbox()                     [{ id, state: "outbox" | "sent" }]
//   onEvent(ref, fn)             fn({ kind: "user" | "delta" | "done", text?, at, sentAt? }); returns off().
//                                sentAt (deltas): when the daemon emitted the row (its agent_stream
//                                timestamp) on the driver's clock; J11 and J15 measure delay from it
//   onStatus(fn)                 fn("up" | "down"); returns off()
//   chatStatus(ref)              "running" | "idle" | ... as the sidebar shows it (the agent's status,
//                                not a stream event: a turn_completed sent while the socket is being
//                                replaced is not replayed to the timeline observation)
//   networkRegained()            the phone OS reports the network is back (the app's handler runs)
//   visibleText(ref)             assistant text the chat shows for the latest turn, after any
//                                catch-up the app does on reconnect (live deltas merged with fetched
//                                history, as the app merges them)
//   transcript(ref)              settled history from the daemon: [{ role: "user"|"assistant", text }]
//   close()
//   upload({ fileName, mimeType, bytes, resumeKey?, onProgress? })   optional (J11, J12): the
//                                outbox's photo upload; resolves { file, error }, onProgress(acked)
//   whenUp()                     optional (J12): resolves when the connection is up
//
// Link control is not the driver's job: journeys get a separate `link` with down() / up() (tc in the
// client container today; the simulator layer supplies its own, e.g. the host's network conditioner).

export const DRIVER_METHODS = [
  "connect",
  "createChat",
  "openChat",
  "compose",
  "outbox",
  "onEvent",
  "onStatus",
  "chatStatus",
  "networkRegained",
  "visibleText",
  "transcript",
  "close",
];

export const LINK_METHODS = ["down", "up"];

export function assertDriver(driver, methods = DRIVER_METHODS) {
  const missing = methods.filter((m) => typeof driver?.[m] !== "function");
  if (missing.length) throw new Error(`driver is missing: ${missing.join(", ")}`);
  return driver;
}

// Words the mock engine streams: "w0 w1 ... w<n-1>". Short words, so the mock emits one per tick.
export function numberedReply(n) {
  return Array.from({ length: n }, (_, i) => `w${i}`).join(" ");
}

// Count gaps and repeats of w0..w<n-1> in a text.
export function gapsAndRepeats(text, n) {
  const seen = new Map();
  for (const m of String(text).matchAll(/\bw(\d+)\b/g)) seen.set(Number(m[1]), (seen.get(Number(m[1])) ?? 0) + 1);
  let missing = 0;
  let repeated = 0;
  for (let i = 0; i < n; i += 1) {
    const k = seen.get(i) ?? 0;
    if (k === 0) missing += 1;
    if (k > 1) repeated += k - 1;
  }
  return { missing, repeated };
}
