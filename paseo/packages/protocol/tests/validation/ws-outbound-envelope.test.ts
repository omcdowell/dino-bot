import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { SessionOutboundMessageSchema, WSOutboundMessageSchema } from "../../src/messages.js";
import { sessionBranches, validateWSOutboundMessage } from "../../src/validation/ws-outbound.js";
import { MAX_WS_FRAME_BYTES } from "../../src/ws-frame-limit.js";

// Contract C1 (phone side): the envelope check plus the defaults pass gives the phone exactly what a
// full zod parse would, for every valid message; it never needs the deep validator in the bundle.

const protocolRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const fixtures = (
  JSON.parse(
    readFileSync(resolve(protocolRoot, "src/__fixtures__/compact-v2-db1-messages.json"), "utf8"),
  ) as Array<{ label: string; message: unknown }>
).map((entry, index) => [`${index} ${entry.label}`, entry.message] as const);

function zodParse(value: unknown): unknown {
  const result = WSOutboundMessageSchema.safeParse(structuredClone(value));
  return result.success ? result.data : null;
}

function envelope(value: unknown): unknown {
  const result = validateWSOutboundMessage(structuredClone(value));
  return result.success ? result.data : null;
}

/** Every variant of `value` with one object key removed, as [path, variant]. */
function* withOneKeyRemoved(value: unknown): Generator<[string, unknown]> {
  const root = structuredClone(value);
  const stack: Array<[unknown, string]> = [[root, ""]];
  while (stack.length > 0) {
    const [node, path] = stack.pop() as [unknown, string];
    if (Array.isArray(node)) {
      node.forEach((child, index) => stack.push([child, `${path}[${index}]`]));
    } else if (typeof node === "object" && node !== null) {
      const record = node as Record<string, unknown>;
      for (const key of Object.keys(record)) {
        const saved = record[key];
        delete record[key];
        yield [`${path}.${key}`, structuredClone(root)];
        record[key] = saved;
        stack.push([saved, `${path}.${key}`]);
      }
    }
  }
}

describe("phone envelope check (contract C1)", () => {
  it("knows every session message type the schema declares", () => {
    const declared = SessionOutboundMessageSchema.options.map((option) => option.shape.type.value);
    expect([...sessionBranches().keys()].sort()).toEqual([...declared].sort());
  });

  it.each(fixtures)("matches the full parse for captured message %s", (_name, message) => {
    const parsed = zodParse(message);
    expect(parsed).not.toBeNull();
    expect(envelope(message)).toEqual(parsed);
  });

  it.each(fixtures)(
    "fills the same defaults as the full parse when a field is missing: %s",
    (_name, message) => {
      let checked = 0;
      for (const [path, variant] of withOneKeyRemoved(message)) {
        const parsed = zodParse(variant);
        if (parsed === null) continue;
        checked += 1;
        expect({ path, value: envelope(variant) }).toEqual({ path, value: parsed });
        if (checked >= 400) break;
      }
    },
  );

  it.each([
    [
      "workspace scripts",
      {
        type: "session",
        message: {
          type: "workspace_update",
          payload: {
            kind: "upsert",
            workspace: {
              id: "w1",
              projectId: "p1",
              projectDisplayName: "p",
              projectRootPath: "/repo",
              projectKind: "git",
              workspaceKind: "local_checkout",
              name: "main",
              status: "done",
              activityAt: null,
              scripts: [
                {
                  scriptName: "web",
                  hostname: "web.localhost",
                  port: 3000,
                  lifecycle: "running",
                  health: null,
                },
              ],
            },
          },
        },
      },
    ],
    [
      "empty pull request timeline",
      { type: "session", message: { type: "pull_request_timeline_response" } },
    ],
  ])("matches the full parse where only defaults fill the gap: %s", (_name, message) => {
    const parsed = zodParse(message);
    if (parsed === null) {
      // The shape moved on: the case no longer parses, so it proves nothing. Fail loudly.
      throw new Error(WSOutboundMessageSchema.safeParse(message).error?.message);
    }
    expect(envelope(message)).toEqual(parsed);
  });

  it("drops unknown types and oversized frames, as the daemon floor requires", () => {
    expect(validateWSOutboundMessage({ type: "not_a_message" }).success).toBe(false);
    expect(
      validateWSOutboundMessage({ type: "session", message: { type: "from_the_future" } }).success,
    ).toBe(false);
    expect(validateWSOutboundMessage({ type: "pong" }, MAX_WS_FRAME_BYTES + 1).success).toBe(false);
    expect(validateWSOutboundMessage([]).success).toBe(false);
    expect(validateWSOutboundMessage({ type: "session", message: "x" }).success).toBe(false);
  });

  it("keeps the full parse for the authentication messages", () => {
    expect(
      validateWSOutboundMessage({ type: "session.token", token: "", expiresAt: 1 }).success,
    ).toBe(false);
    expect(
      validateWSOutboundMessage({ type: "hello.rejected", reason: "nope", accepts: [] }).success,
    ).toBe(false);
  });
});
