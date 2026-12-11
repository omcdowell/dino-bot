/**
 * Sudo approval against a real daemon with a password: the askpass helper's session (local
 * credential) asks, the phone (password over direct E2EE) sees the request and answers, and the
 * password comes back to the helper only. Roles come from how each socket was admitted.
 */
import { afterEach, describe, expect, test } from "vitest";
import { DaemonClient as SharedDaemonClient } from "@getpaseo/client/internal/daemon-client";
import type { SudoRequest } from "@getpaseo/protocol/messages";
import { createTestPaseoDaemon, type TestPaseoDaemon } from "../test-utils/paseo-daemon.js";
import { hashDaemonPassword } from "../auth.js";
import { loadOrCreateDaemonKeyPair } from "../daemon-keypair.js";
import { readLocalCredential } from "../local-credential.js";
import type { SudoAskerChecker } from "../sudo/sudo-asker.js";

const PASSWORD = "dinobot-sudo-e2e-daemon-password-0123456789";
const SUDO_MARKER = "sudo-marker-e2e-5b1d0c";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!().catch(() => undefined);
});

/**
 * The helper here is this test process, not sudo's askpass child, so the daemon's real check
 * (sudo/sudo-asker.ts) refuses it; these tests stand in a check that accepts it. The last test
 * keeps the real one.
 */
const acceptAnyAsker: SudoAskerChecker = async () => ({ ok: true, pid: 1, sudoPid: 1 });

async function startDaemon(
  /** null: the daemon's real check. */
  sudoAskerCheck: SudoAskerChecker | null = acceptAnyAsker,
): Promise<{ daemon: TestPaseoDaemon; publicKeyB64: string }> {
  const daemon = await createTestPaseoDaemon({
    auth: { password: hashDaemonPassword(PASSWORD) },
    ...(sudoAskerCheck ? { sudoAskerCheck } : {}),
  });
  cleanups.push(() => daemon.close());
  const keyPair = await loadOrCreateDaemonKeyPair(daemon.paseoHome);
  return { daemon, publicKeyB64: keyPair.publicKeyB64 };
}

function track<T extends SharedDaemonClient>(client: T): T {
  cleanups.push(() => client.close());
  return client;
}

async function connectHelper(daemon: TestPaseoDaemon): Promise<SharedDaemonClient> {
  const token = readLocalCredential(daemon.paseoHome);
  expect(token).toBeTruthy();
  const helper = track(
    new SharedDaemonClient({
      url: `ws://127.0.0.1:${daemon.port}/ws`,
      clientId: "clsk_sudo_helper",
      clientType: "cli",
      localCredential: () => token ?? undefined,
      reconnect: { enabled: false },
    }),
  );
  await helper.connect();
  return helper;
}

/** The app: password over direct E2EE (a phone), or plain on this machine (the web app the
 * daemon serves, which proves the password in the upgrade's bearer header). */
async function connectPhone(
  daemon: TestPaseoDaemon,
  publicKeyB64: string | null,
): Promise<SharedDaemonClient> {
  const phone = track(
    new SharedDaemonClient({
      url: `ws://127.0.0.1:${daemon.port}/ws`,
      clientId: publicKeyB64 ? "clsk_sudo_phone" : "clsk_sudo_web",
      password: PASSWORD,
      reconnect: { enabled: false },
      ...(publicKeyB64 ? { e2ee: { enabled: true, daemonPublicKeyB64: publicKeyB64 } } : {}),
    }),
  );
  await phone.connect();
  return phone;
}

/**
 * Resolves with the first request list that satisfies `accept`: pushed, or listed once the
 * subscription is live (as the app's SudoRequestsSync does), since an ask on another socket may
 * land before the subscription does.
 */
function nextRequests(
  phone: SharedDaemonClient,
  accept: (requests: SudoRequest[]) => boolean,
): Promise<SudoRequest[]> {
  return new Promise((resolve, reject) => {
    const check = (requests: SudoRequest[]) => {
      if (accept(requests)) resolve(requests);
    };
    const observation = phone.observeEvents(["sudo.requests.update"]);
    cleanups.push(() => observation.release());
    observation.subscribe({
      snapshot: () => {
        phone.sudoListRequests().then(check, reject);
      },
      update: (message) => {
        if (message.type === "sudo.requests.update") check(message.payload.requests);
      },
    });
  });
}

const ASK = {
  requester: "worker:e2e",
  argv: ["apt-get", "install", "-y", "a package name with spaces"],
  cwd: "/srv/e2e",
  reason: "e2e",
  runAs: null,
  preserveEnv: false,
  runId: "run-e2e",
};

describe("sudo approval", () => {
  test("helper asks, the phone sees it and approves over E2EE, the helper gets the password", async () => {
    const { daemon, publicKeyB64 } = await startDaemon();
    const helper = await connectHelper(daemon);
    const phone = await connectPhone(daemon, publicKeyB64);
    expect(helper.getLastServerInfoMessage()?.features?.sudoApproval).toBe(true);

    const shown = nextRequests(phone, (requests) => requests.length === 1);
    const asked = helper.sudoAsk(ASK);
    const [request] = await shown;
    expect(request).toMatchObject({
      requester: "worker:e2e",
      argv: ASK.argv,
      cwd: "/srv/e2e",
      attempt: 1,
    });
    expect(await phone.sudoListRequests()).toEqual([request]);

    // The helper (local credential) may not answer; the phone may not ask.
    await expect(
      helper.sudoAnswer({ sudoRequestId: request!.id, decision: "approve", password: "x" }),
    ).resolves.toMatchObject({ ok: false, error: "not_allowed" });
    await expect(phone.sudoAsk({ ...ASK, requester: "phone" })).resolves.toMatchObject({
      outcome: "refused",
    });
    // The helper's own list is empty: only the app sees requests.
    expect(await helper.sudoListRequests()).toEqual([]);

    const cleared = nextRequests(phone, (requests) => requests.length === 0);
    await expect(
      phone.sudoAnswer({ sudoRequestId: request!.id, decision: "approve", password: SUDO_MARKER }),
    ).resolves.toEqual({ requestId: expect.any(String), ok: true, error: null });
    await expect(asked).resolves.toMatchObject({ outcome: "approved", password: SUDO_MARKER });
    await cleared;
  });

  test("the web app on this machine (password in the upgrade header) answers; the helper sees no pushes", async () => {
    const { daemon } = await startDaemon();
    const web = await connectPhone(daemon, null);
    const helper = await connectHelper(daemon);
    const helperSaw: SudoRequest[][] = [];
    const helperObservation = helper.observeEvents(["sudo.requests.update"]);
    cleanups.push(() => helperObservation.release());
    helperObservation.subscribe({
      snapshot: () => undefined,
      update: (message) => {
        if (message.type === "sudo.requests.update") helperSaw.push(message.payload.requests);
      },
    });

    const shown = nextRequests(web, (requests) => requests.length === 1);
    const asked = helper.sudoAsk(ASK);
    const [request] = await shown;
    const cleared = nextRequests(web, (requests) => requests.length === 0);
    await expect(
      web.sudoAnswer({ sudoRequestId: request!.id, decision: "approve", password: SUDO_MARKER }),
    ).resolves.toMatchObject({ ok: true, error: null });
    await expect(asked).resolves.toMatchObject({ outcome: "approved", password: SUDO_MARKER });
    await cleared;
    // The web app may not ask: it proved the password, so it is the app, not a local process.
    await expect(web.sudoAsk({ ...ASK, runId: "run-web" })).resolves.toMatchObject({
      outcome: "refused",
    });
    // The helper's subscription never received either update (open, then closed).
    expect(helperSaw).toEqual([]);
  });

  test("deny fails the helper cleanly; a closed helper withdraws its request", async () => {
    const { daemon, publicKeyB64 } = await startDaemon();
    const phone = await connectPhone(daemon, publicKeyB64);

    const helper = await connectHelper(daemon);
    const shown = nextRequests(phone, (requests) => requests.length === 1);
    const asked = helper.sudoAsk(ASK);
    const [request] = await shown;
    await phone.sudoAnswer({ sudoRequestId: request!.id, decision: "deny" });
    const denied = await asked;
    expect(denied).toMatchObject({ outcome: "denied" });
    expect(denied).not.toHaveProperty("password");

    const leaving = await connectHelper(daemon);
    const shownAgain = nextRequests(phone, (requests) => requests.length === 1);
    void leaving.sudoAsk({ ...ASK, runId: "run-leaving" }).catch(() => undefined);
    await shownAgain;
    const withdrawn = nextRequests(phone, (requests) => requests.length === 0);
    await leaving.close();
    await withdrawn;
  });

  test("the real check refuses an asker that is not sudo's askpass helper: no card, no password", async () => {
    const { daemon, publicKeyB64 } = await startDaemon(null);
    const phone = await connectPhone(daemon, publicKeyB64);
    const helper = await connectHelper(daemon);
    const phoneSaw: SudoRequest[][] = [];
    const observation = phone.observeEvents(["sudo.requests.update"]);
    cleanups.push(() => observation.release());
    observation.subscribe({
      snapshot: () => undefined,
      update: (message) => {
        if (message.type === "sudo.requests.update") phoneSaw.push(message.payload.requests);
      },
    });

    const result = await helper.sudoAsk(ASK);
    expect(result).toMatchObject({
      outcome: "refused",
      message: expect.stringMatching(/askpass helper, run by sudo/),
    });
    expect(result).not.toHaveProperty("password");
    expect(await phone.sudoListRequests()).toEqual([]);
    expect(phoneSaw).toEqual([]);
  });
});
