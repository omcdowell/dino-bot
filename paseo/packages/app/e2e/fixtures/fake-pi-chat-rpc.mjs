import path from "node:path";
import readline from "node:readline";
import { answerEntryCapture } from "./fake-pi-capture.mjs";

// A pi that answers the RPC handshake and names a session file in its working directory, so a
// spec can write that file and see the daemon read an archived chat without starting pi again.
const sessionFile = path.join(process.cwd(), "pi-session.jsonl");
const write = (value) => process.stdout.write(`${JSON.stringify(value)}\n`);
const lines = readline.createInterface({ input: process.stdin });

for await (const line of lines) {
  const command = JSON.parse(line);
  if (answerEntryCapture(command, [], write)) continue;
  let data = {};
  if (command.type === "get_available_models") {
    data = { models: [{ provider: "e2e", id: "pi-chat-model", name: "Pi chat model" }] };
  } else if (command.type === "get_state") {
    data = {
      sessionId: "e2e-pi-chat-session",
      sessionFile,
      thinkingLevel: "medium",
      isStreaming: false,
      isCompacting: false,
      messageCount: 0,
      pendingMessageCount: 0,
    };
  } else if (command.type === "get_messages") {
    data = { messages: [] };
  }
  write({ id: command.id, type: "response", command: command.type, success: true, data });
}
