/**
 * Expo push tokens (`register-expo`): app builds with push transport "expo" (the DinoBot TestFlight
 * build) register an Expo token instead of a raw APNs one; alerts go to it through Expo's push
 * service next to the raw-APNs devices, in the default apns mode (no config change).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { ApnsService } from "../server/service.ts";
import { httpStatus } from "../server/endpoint.ts";
import { registerExpoRpc, revokeExpoRpc } from "../shared/rpc.ts";
import type { FetchLike } from "../server/expo.ts";
import { fakeApns, settings, tempDir, throwawayKey, TOKEN_A, type Responder } from "./helpers.ts";

type T = Parameters<typeof tempDir>[0] & { after(fn: () => unknown): void };

const EXPO_A = "ExponentPushToken[aaaaaaaaaaaaaaaaaaaaaa]";
const EXPO_B = "ExponentPushToken[bbbbbbbbbbbbbbbbbbbbbb]";
const msg = { sender: "flint", title: "Flint", body: "CS6004 viva in 1 h", data: { kind: "bot-dm", dmId: "X" } };

type Ticket = Record<string, unknown>;
type Reply = Ticket[] | { http: number } | "network";

async function service(t: T, opts: { reply?: (n: number) => Reply; responder?: Responder; over?: Parameters<typeof settings>[2] } = {}) {
  const dir = tempDir(t);
  const { keyPath } = throwawayKey(dir);
  const fake = await fakeApns(t, opts.responder);
  const clock = { now: Date.parse("2026-11-07T09:00:00Z") };
  const expoSeen: Array<{ url: string; body: Array<Record<string, any>> }> = [];
  const expoFetch: FetchLike = async (url, init) => {
    const body = JSON.parse(init.body) as Array<Record<string, any>>;
    expoSeen.push({ url, body });
    const reply = (opts.reply ?? (() => body.map((_, i) => ({ status: "ok", id: `ticket-${i}` }))))(expoSeen.length);
    if (reply === "network") throw Object.assign(new Error("boom"), { name: "TypeError" });
    if (!Array.isArray(reply)) return { ok: false, status: reply.http, json: async () => ({}) };
    return { ok: true, status: 200, json: async () => ({ data: reply }) };
  };
  const state = join(dir, "state");
  const svc = new ApnsService({ settings: settings(state, keyPath, opts.over), transport: fake.transport, now: () => clock.now, retryDelayMs: () => 1, expoFetch });
  t.after(() => svc.stop());
  return { svc, dir: state, clock, expoSeen, apnsSeen: fake.seen };
}

const logOf = (dir: string) =>
  readFileSync(join(dir, "push-log.jsonl"), "utf8")
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l));

test("register-expo / revoke-expo RPCs accept Expo tokens only", () => {
  assert.equal(registerExpoRpc.name, "register-expo");
  assert.equal(registerExpoRpc.input.safeParse({ token: EXPO_A }).success, true);
  assert.equal(registerExpoRpc.input.safeParse({ token: "ExpoPushToken[xxxxxxxxxx]", name: null }).success, true);
  assert.equal(registerExpoRpc.input.safeParse({ token: TOKEN_A }).success, false, "raw APNs token goes to register");
  assert.equal(registerExpoRpc.input.safeParse({ token: "ExponentPushToken[a b]" }).success, false);
  assert.equal(revokeExpoRpc.name, "revoke-expo");
  assert.equal(revokeExpoRpc.input.safeParse({ token: EXPO_A }).success, true);
});

test("registerExpo stores the token (600), refresh is no duplicate, logged by tail only", async (t) => {
  const s = await service(t);
  assert.deepEqual(s.svc.registerExpo({ token: EXPO_A, name: null }), { ok: true, devices: 1, reason: null });
  assert.deepEqual(s.svc.registerExpo({ token: EXPO_A }), { ok: true, devices: 1, reason: null });
  assert.equal(s.svc.expoDevices.list().length, 1);
  assert.equal(statSync(join(s.dir, "expo-devices.json")).mode & 0o777, 0o600);
  assert.equal(s.svc.status().expoDevices, 1);
  const log = readFileSync(join(s.dir, "push-log.jsonl"), "utf8");
  assert.ok(!log.includes(EXPO_A), "full Expo token never logged");
  assert.equal(logOf(s.dir).filter((e) => e.event === "registered" && e.via === "expo").length, 1);
  assert.throws(() => s.svc.registerExpo({ token: TOKEN_A }), /not an Expo push token/);
});

test("apns mode with only an Expo token: no longer no_device; sent through Expo with source and serverId", async (t) => {
  const s = await service(t);
  assert.equal((await s.svc.notify(msg)).code, "no_device", "nothing registered yet");
  s.svc.registerExpo({ token: EXPO_A });
  const out = await s.svc.notify(msg);
  assert.equal(out.ok, true);
  assert.equal((out as { sent: number }).sent, 1);
  assert.equal(s.apnsSeen.length, 0, "no raw-APNs call without raw devices");
  assert.equal(s.expoSeen.length, 1);
  assert.equal(s.expoSeen[0]!.url, "https://exp.host/--/api/v2/push/send");
  const m = s.expoSeen[0]!.body[0]!;
  assert.equal(m.to, EXPO_A);
  assert.equal(m.title, msg.title);
  assert.equal(m.body, msg.body);
  assert.deepEqual(m.data, { kind: "bot-dm", serverId: "srv_test", dmId: "X", source: "paseo-apns" });
  const sent = logOf(s.dir).at(-1);
  assert.equal(sent.event, "sent");
  assert.equal(sent.devices[0].via, "expo");
  assert.ok(!readFileSync(join(s.dir, "push-log.jsonl"), "utf8").includes(EXPO_A));
  assert.equal((await s.svc.notify(msg)).code, "rate_limited", "same alert window as raw APNs");
});

test("raw-APNs devices and Expo tokens both get the alert", async (t) => {
  const s = await service(t);
  s.svc.register({ token: TOKEN_A, environment: "production", topic: "com.example.app" });
  s.svc.registerExpo({ token: EXPO_A });
  s.svc.registerExpo({ token: EXPO_B });
  const out = await s.svc.notify(msg);
  assert.equal(out.ok, true);
  assert.equal((out as { sent: number }).sent, 3);
  assert.equal(s.apnsSeen.length, 1);
  assert.deepEqual(s.expoSeen[0]!.body.map((m) => m.to).sort(), [EXPO_A, EXPO_B]);
});

test("Expo DeviceNotRegistered drops the token; nothing delivered: expo_failed (502), slot given back", async (t) => {
  const s = await service(t, { reply: () => [{ status: "error", message: "gone", details: { error: "DeviceNotRegistered" } }] });
  s.svc.registerExpo({ token: EXPO_A });
  const out = await s.svc.notify(msg);
  assert.equal(out.code, "expo_failed");
  assert.equal(httpStatus(out), 502);
  assert.equal(s.svc.expoDevices.list().length, 0);
  assert.ok(logOf(s.dir).some((e) => e.event === "token-dropped" && e.via === "expo" && e.reason === "DeviceNotRegistered"));
  assert.equal(logOf(s.dir).at(-1).event, "failed");
  assert.equal(s.svc.limiter.check("flint", s.clock.now).ok, true, "slot returned");
  assert.equal((await s.svc.notify(msg)).code, "no_device", "dropped token is gone");
});

test("other Expo errors (InvalidCredentials, HTTP, network) keep the token and return the slot", async (t) => {
  for (const reply of [[{ status: "error", details: { error: "InvalidCredentials" } }], { http: 503 }, "network"] as Reply[]) {
    const s = await service(t, { reply: () => reply });
    s.svc.registerExpo({ token: EXPO_A });
    const out = await s.svc.notify(msg);
    assert.equal(out.code, "expo_failed", JSON.stringify(reply));
    assert.equal(s.svc.expoDevices.list().length, 1);
    assert.equal(s.svc.limiter.check("flint", s.clock.now).ok, true);
  }
});

test("Expo delivers while the raw-APNs device is gone: sent, the dead raw token dropped", async (t) => {
  const s = await service(t, { responder: () => ({ status: 410, reason: "Unregistered" }) });
  s.svc.register({ token: TOKEN_A, environment: "production", topic: "com.example.app" });
  s.svc.registerExpo({ token: EXPO_A });
  const out = await s.svc.notify(msg);
  assert.equal(out.ok, true);
  assert.equal((out as { sent: number; failed: number }).failed, 1);
  assert.equal(s.svc.devices.list().length, 0);
  assert.equal(s.svc.expoDevices.list().length, 1);
});

test("revokeExpo removes the token; notify is no_device again", async (t) => {
  const s = await service(t);
  s.svc.registerExpo({ token: EXPO_A });
  assert.deepEqual(s.svc.revokeExpo(EXPO_A), { ok: true, removed: true });
  assert.deepEqual(s.svc.revokeExpo(EXPO_A), { ok: true, removed: false });
  assert.equal((await s.svc.notify(msg)).code, "no_device");
  assert.equal(s.expoSeen.length, 0);
});

test("local mode: Expo token stored but nothing sent (push_off)", async (t) => {
  const s = await service(t, { over: { mode: "local", apns: null } });
  assert.match(s.svc.registerExpo({ token: EXPO_A }).reason ?? "", /mode local/);
  assert.equal((await s.svc.notify(msg)).code, "push_off");
  assert.equal(s.expoSeen.length, 0);
});

test("apns mode without a usable APNs config still sends to Expo tokens", async (t) => {
  const s = await service(t, { over: { apns: null, configError: "config.json missing" } });
  assert.equal((await s.svc.notify(msg)).code, "not_configured", "nothing to send to");
  s.svc.registerExpo({ token: EXPO_A });
  assert.equal((await s.svc.notify(msg)).ok, true);
});
