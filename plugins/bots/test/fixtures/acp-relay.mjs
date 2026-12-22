// A fake ACP agent's process (acp-relay.mjs <port> <key>): it relays its stdio to a test's loopback port, where the test plays the agent
// (test/acp-fake-agent.ts). Lines starting {"$" from the test are orders to this process, not to the client:
//   {"$":"exit","code":n}     exit now (an agent that dies)
//   {"$":"ignore-term"}       ignore SIGTERM and a closed stdin from now on (a wedged agent; answers {"$":"ignoring"})
import { connect } from "node:net";
import { createInterface } from "node:readline";

const port = Number(process.argv[2]);
const key = process.argv[3] ?? ""; // the fake's key: proves to it that this connection is its relay
let wedged = false;
process.on("SIGTERM", () => {
  if (!wedged) process.exit(0);
});
const sock = connect(port, "127.0.0.1");
sock.on("connect", () => sock.write(`${JSON.stringify({ $: "hello", pid: process.pid, key, agentId: process.env.PASEO_AGENT_ID ?? null })}\n`));
sock.on("error", () => process.exit(3));
sock.on("close", () => {
  if (!wedged) process.exit(0);
});
createInterface({ input: sock }).on("line", (line) => {
  if (line.startsWith('{"$"')) {
    const order = JSON.parse(line);
    if (order.$ === "exit") process.exit(order.code ?? 0);
    if (order.$ === "ignore-term") {
      wedged = true;
      sock.write(`${JSON.stringify({ $: "ignoring" })}\n`);
    }
    return;
  }
  process.stdout.write(`${line}\n`);
});
const stdin = createInterface({ input: process.stdin });
stdin.on("line", (line) => sock.write(`${line}\n`));
stdin.on("close", () => {
  if (!wedged) process.exit(0);
});
