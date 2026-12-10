// Fixture provider for the iOS simulator layer's steer-order check (fix/steer-order). It behaves like
// an engine that folds a steer into its turn at the next tool result: it answers a steer with
// prompt_result row "on-take" and records the steer's user row only when the running tool call ends.
// A turn: assistant text streams for ~60 s (the steer is sent during it), then a short tool
// call, then pending steers are taken (their user rows appear), then a closing assistant message.
// With the fix the steer row sits after the tool call; without it the daemon records the row at
// admission, in the middle of the streaming reply, above the tool call.
// No imports: Paseo compiles this file and runs it in the plugin subprocess.

const WORDS = 40;
const WORD_MS = 1_500; // 60 s of streaming: time for Maestro to type and send the steer
const TOOL_MS = 3_000;
const CAPABILITIES = ["prompt.message", "prompt.steer"];

type Emit = (event: Record<string, unknown>) => void;

interface Session {
  cwd: string;
  turn: number;
  active: string | null;
  steers: { id: string; text: string }[];
}

function textOf(prompt: any): string {
  const content = prompt?.input?.content ?? [];
  return content.filter((p: any) => p.type === "text").map((p: any) => p.text).join("\n");
}

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

function provider() {
  return {
    id: "ios-sim-steer",
    label: "Steer fixture",
    description: "iOS simulator layer fixture: folds steers at the next tool result",
    icon: "icon.svg",
    async connect(request: { versions: number[]; capabilities: string[] }) {
      if (!request.versions.includes(1)) throw new Error("Provider protocol version 1 is required");
      const capabilities = request.capabilities.filter((c) => CAPABILITIES.includes(c));
      const listeners = new Set<(e: unknown) => void>();
      const sessions = new Map<string, Session>();
      let closed = false;
      const emit: Emit = (e) => {
        if (!closed) for (const l of listeners) l(e);
      };

      async function runTurn(sessionId: string, s: Session, turnId: string, clientMessageId: string, text: string) {
        const n = s.turn;
        emit({ type: "timeline.item", sessionId, item: { type: "user_message", id: `u-${n}`, text, clientMessageId } });
        emit({ type: "session.turn", sessionId, turnId, state: "started" });
        let said = "Reading the project";
        emit({ type: "timeline.item", sessionId, item: { type: "assistant_message", id: `a-${n}-1`, text: said } });
        for (let i = 0; i < WORDS; i += 1) {
          await wait(WORD_MS);
          said += ` r${i}`;
          emit({ type: "timeline.item", sessionId, item: { type: "assistant_message", id: `a-${n}-1`, text: said } });
        }
        const call = { type: "tool_call", id: `t-${n}`, callId: `call-${n}`, name: "shell", detail: { type: "shell", command: "ls -la" } };
        emit({ type: "timeline.item", sessionId, item: { ...call, status: "running", error: null } });
        await wait(TOOL_MS);
        emit({ type: "timeline.item", sessionId, item: { ...call, status: "completed", error: null } });
        // The engine takes the steers now: their rows go here, after the tool call.
        for (const st of s.steers.splice(0)) {
          emit({ type: "timeline.item", sessionId, item: { type: "user_message", id: `s-${st.id}`, text: st.text, clientMessageId: st.id } });
        }
        emit({ type: "timeline.item", sessionId, item: { type: "assistant_message", id: `a-${n}-2`, text: "Steer taken after the tool call. Done." } });
        emit({ type: "session.turn", sessionId, turnId, state: "completed" });
        s.active = null;
      }

      function dispatch(input: any) {
        const sessionId = input.sessionId;
        switch (input.type) {
          case "catalog":
            emit({
              type: "catalog",
              requestId: input.requestId,
              catalog: { models: [{ id: "fold", label: "Fold" }], modes: [{ id: "build", label: "Build" }], defaultModel: "fold", defaultMode: "build" },
            });
            return;
          case "sessions":
            emit({ type: "sessions", requestId: input.requestId, sessions: [] });
            return;
          case "session.open": {
            sessions.set(sessionId, { cwd: input.config.cwd, turn: 0, active: null, steers: [] });
            emit({
              type: "session.opened",
              requestId: input.requestId,
              sessionId,
              capabilities,
              restoration: "core",
              title: input.config.title,
              cwd: input.config.cwd,
            });
            emit({ type: "session.ready", requestId: input.requestId, sessionId });
            return;
          }
          case "session.prompt": {
            const s = sessions.get(sessionId);
            if (!s) return;
            const id = input.prompt.clientMessageId;
            const text = textOf(input.prompt);
            if (s.active) {
              // A steer (or a send while busy): taken at the next tool result.
              s.steers.push({ id, text });
              emit({ type: "session.prompt_result", sessionId, clientMessageId: id, result: { type: "steer", turnId: s.active, row: "on-take" } });
              return;
            }
            s.turn += 1;
            const turnId = `turn-${s.turn}`;
            s.active = turnId;
            emit({ type: "session.prompt_result", sessionId, clientMessageId: id, result: { type: "turn", turnId, row: "on-take" } });
            void runTurn(sessionId, s, turnId, id, text);
            return;
          }
          case "session.interrupt":
          case "session.configure":
          case "session.revert":
            emit({ type: "request.completed", requestId: input.requestId });
            return;
          case "session.permission":
            emit({ type: "session.permission_resolved", sessionId, permissionId: input.permissionId });
            return;
          case "session.close":
            sessions.delete(sessionId);
            emit({ type: "session.closed", sessionId });
            emit({ type: "request.completed", requestId: input.requestId });
            return;
          default:
            if (input.requestId) emit({ type: "request.completed", requestId: input.requestId });
        }
      }

      return {
        version: 1,
        capabilities,
        async send(input: any) {
          if (closed) throw new Error("Provider connection is closed");
          if (input.type !== "session.open" && "sessionId" in input && !sessions.has(input.sessionId)) {
            throw new Error(`Unknown session: ${input.sessionId}`);
          }
          queueMicrotask(() => dispatch(input));
        },
        onEvent(listener: (e: unknown) => void) {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
        async close() {
          closed = true;
          listeners.clear();
          sessions.clear();
        },
      };
    },
  };
}

export default function contribute(server: { registerProvider(p: unknown): void }) {
  server.registerProvider(provider());
  return () => {};
}
