import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { readPiStoredMessages } from "./stored-messages.js";

let root: string;
beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), "paseo-pi-stored-messages-"));
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

function line(value: unknown): string {
  return `${JSON.stringify(value)}\n`;
}

it("reads the user and assistant text of the active branch, oldest first", async () => {
  const file = path.join(root, "session.jsonl");
  await writeFile(
    file,
    [
      line({ type: "session", version: 3, id: "s", cwd: "/x" }),
      line({ type: "model_change", id: "m", parentId: null }),
      line({
        type: "message",
        id: "u1",
        parentId: "m",
        message: { role: "user", content: [{ type: "text", text: "first question" }] },
      }),
      line({
        type: "message",
        id: "a1",
        parentId: "u1",
        message: {
          role: "assistant",
          content: [
            { type: "thinking", thinking: "secret reasoning" },
            { type: "text", text: "first answer" },
            { type: "toolCall", id: "t", name: "bash", arguments: { command: "ls" } },
          ],
        },
      }),
      // A branch that was rewound away from: not on the path to the leaf.
      line({
        type: "message",
        id: "u2-old",
        parentId: "a1",
        message: { role: "user", content: "abandoned branch" },
      }),
      line({
        type: "message",
        id: "r1",
        parentId: "a1",
        message: { role: "toolResult", content: [{ type: "text", text: "tool output" }] },
      }),
      line({
        type: "message",
        id: "u2",
        parentId: "r1",
        message: { role: "user", content: "second question" },
      }),
      "not json\n",
    ].join(""),
  );
  expect(await readPiStoredMessages(file)).toEqual([
    { role: "user", text: "first question" },
    { role: "assistant", text: "first answer" },
    { role: "user", text: "second question" },
  ]);
});

it("returns null for a missing file", async () => {
  expect(await readPiStoredMessages(path.join(root, "missing.jsonl"))).toBeNull();
});

it("reads pi's own line layout, skipping tool results by their head, and rereads a changed file", async () => {
  const file = path.join(root, "pi.jsonl");
  const entry = (id: string, parentId: string | null, message: unknown) =>
    line({ type: "message", id, parentId, timestamp: "2026-12-01T00:00:00.000Z", message });
  const base = [
    line({ type: "session", version: 3, id: "s", timestamp: "t", cwd: "/x" }),
    entry("u1", null, { role: "user", content: [{ type: "text", text: "zebra?" }] }),
    entry("r1", "u1", { role: "toolResult", content: [{ type: "text", text: "zebra in a tool" }] }),
    entry("a1", "r1", { role: "assistant", content: [{ type: "text", text: "a zebra" }] }),
  ];
  await writeFile(file, base.join(""));
  expect(await readPiStoredMessages(file)).toEqual([
    { role: "user", text: "zebra?" },
    { role: "assistant", text: "a zebra" },
  ]);
  await writeFile(
    file,
    [...base, entry("u2", "a1", { role: "user", content: "and a horse, longer line" })].join(""),
  );
  expect(await readPiStoredMessages(file)).toEqual([
    { role: "user", text: "zebra?" },
    { role: "assistant", text: "a zebra" },
    { role: "user", text: "and a horse, longer line" },
  ]);
});
