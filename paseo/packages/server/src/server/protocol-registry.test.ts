import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, test, vi } from "vitest";
import { CLIENT_CAPS } from "@getpaseo/protocol/client-capabilities";
import {
  SessionInboundMessageSchema,
  SessionOutboundMessageSchema,
  WSOutboundMessageSchema,
  type SessionInboundMessage,
} from "@getpaseo/protocol/messages";
import {
  INBOUND_REGISTRY,
  OUTBOUND_REGISTRY,
  inboundEntry,
  inboundSchema,
  outboundSchema,
  type InboundHandlerGroup,
} from "./protocol-registry.js";
import { decideLane } from "./lane-policy.js";
import { Session } from "./session.js";

// Contract C1 (AR1 §3.4): every message type has a schema, a handler, a lane and a minimum
// version, the session dispatches through the table, and messages captured from the floor build
// still decode.

const PROTOCOL_VERSION = 1;

function unionTypes(options: readonly unknown[]): string[] {
  return options.map(
    (option) => (option as { shape: { type: { value: string } } }).shape.type.value,
  );
}

const inboundTypes = unionTypes(SessionInboundMessageSchema.options);
const outboundTypes = unionTypes(SessionOutboundMessageSchema.options);

function source(relative: string): string {
  return readFileSync(fileURLToPath(new URL(relative, import.meta.url)), "utf8");
}

/** Method bodies of session.ts by name, with the dispatch* methods each one calls. */
function sessionMethodClosure(name: string): string {
  const text = source("./session.ts");
  const heads = [...text.matchAll(/\n {2}(?:private |public )?(?:async )?(\w+)\s*\(/g)];
  const bodies = new Map<string, string>();
  heads.forEach((match, index) => {
    const end = heads[index + 1]?.index ?? text.length;
    bodies.set(match[1]!, (bodies.get(match[1]!) ?? "") + text.slice(match.index, end));
  });
  const seen = new Set<string>();
  const walk = (method: string): string => {
    if (seen.has(method) || !bodies.has(method)) return "";
    seen.add(method);
    const body = bodies.get(method)!;
    const callees = [...body.matchAll(/this\.(dispatch\w+)\(/g)].map((m) => m[1]!);
    return body + callees.map(walk).join("");
  };
  return walk(name);
}

function groupMethod(group: InboundHandlerGroup): string {
  return `dispatch${group[0]!.toUpperCase()}${group.slice(1)}Message`;
}

describe("C1 protocol registry", () => {
  test("the tables list exactly the wire unions, each type once", () => {
    expect(Object.keys(INBOUND_REGISTRY).sort()).toEqual([...inboundTypes].sort());
    expect(Object.keys(OUTBOUND_REGISTRY).sort()).toEqual([...outboundTypes].sort());
    expect(new Set(inboundTypes).size).toBe(inboundTypes.length);
    expect(new Set(outboundTypes).size).toBe(outboundTypes.length);
  });

  test("every type has a schema, a handler or lane, and a valid minimum version", () => {
    const capabilities = new Set<string>(Object.values(CLIENT_CAPS));
    for (const type of inboundTypes) {
      const entry = INBOUND_REGISTRY[type as SessionInboundMessage["type"]];
      expect(inboundSchema(type as never), type).toBeDefined();
      expect(entry.since, type).toBeGreaterThanOrEqual(1);
      expect(entry.since, type).toBeLessThanOrEqual(PROTOCOL_VERSION);
      if (entry.capability) expect(capabilities.has(entry.capability), type).toBe(true);
    }
    for (const [type, entry] of Object.entries(OUTBOUND_REGISTRY)) {
      expect(outboundSchema(type as never), type).toBeDefined();
      expect(entry.lane === "dynamic" || (entry.lane >= 0 && entry.lane <= 6), type).toBe(true);
      expect(entry.since, type).toBeLessThanOrEqual(PROTOCOL_VERSION);
      if (entry.capability) expect(capabilities.has(entry.capability), type).toBe(true);
    }
    expect(inboundEntry("no.such.request")).toBeNull();
  });

  test("the session routes every inbound type to its registry group", async () => {
    // The real dispatch code, with every group handler replaced by a recorder.
    const session = Object.create(Session.prototype) as Record<string, unknown>;
    const calls: Array<[string, string]> = [];
    const groups = new Set(Object.values(INBOUND_REGISTRY).map((entry) => entry.handler));
    for (const group of groups) {
      session[groupMethod(group)] = (msg: SessionInboundMessage) => {
        calls.push([msg.type, group]);
        return Promise.resolve();
      };
    }
    const unimplemented = vi.fn();
    session.replyUnimplemented = unimplemented;
    const dispatch = (Session.prototype as unknown as Record<string, Function>)
      .dispatchInboundMessage!;
    for (const type of inboundTypes) await dispatch.call(session, { type });
    expect(calls).toEqual(
      inboundTypes.map((type) => [
        type,
        INBOUND_REGISTRY[type as SessionInboundMessage["type"]].handler,
      ]),
    );
    expect(unimplemented).not.toHaveBeenCalled();
    // An unknown type gets an answer instead of silence.
    await dispatch.call(session, { type: "no.such.request", requestId: "r" });
    expect(unimplemented).toHaveBeenCalledTimes(1);
  });

  test("each group's handler handles every type the table gives it", () => {
    const terminalController = source("../terminal/terminal-session-controller.ts");
    // The sudo group's method delegates to its own module (session.ts dispatchSudoMessage).
    const sudoSession = source("./sudo/sudo-session.ts");
    for (const type of inboundTypes) {
      const group = INBOUND_REGISTRY[type as SessionInboundMessage["type"]].handler;
      const body = sessionMethodClosure(groupMethod(group));
      expect(body.length, group).toBeGreaterThan(0);
      const handled =
        body.includes(`"${type}"`) ||
        (group === "orchestrationSkills" && type.startsWith("agent.skills.")) ||
        (group === "terminal" && terminalController.includes(`"${type}"`)) ||
        (group === "sudo" && sudoSession.includes(`"${type}"`));
      expect(handled, `${type} -> ${group}`).toBe(true);
    }
  });

  test("lane policy uses the declared lane of every non-dynamic type", () => {
    for (const [type, entry] of Object.entries(OUTBOUND_REGISTRY)) {
      if (entry.lane === "dynamic") continue;
      const decision = decideLane(
        { type: "session", message: { type, payload: {} } as never },
        10,
        { focusedAgentId: null },
      );
      expect(decision.lane, type).toBe(entry.lane);
    }
  });

  test("messages captured from the floor build still decode, and their types are registered", () => {
    const fixtures = JSON.parse(
      source("../../../protocol/src/__fixtures__/compact-v2-db1-messages.json"),
    ) as Array<{ label: string; message: unknown }>;
    expect(fixtures.length).toBeGreaterThan(40);
    for (const fixture of fixtures) {
      const parsed = WSOutboundMessageSchema.safeParse(fixture.message);
      expect(parsed.success, fixture.label).toBe(true);
      if (parsed.success && parsed.data.type === "session") {
        expect(Object.hasOwn(OUTBOUND_REGISTRY, parsed.data.message.type), fixture.label).toBe(
          true,
        );
      }
    }
  });
});
