import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import { stableDaemonPasswordHash } from "./auth.js";
import { loadOrCreateDaemonKeyPair } from "./daemon-keypair.js";
import { publishLocalCredential, readLocalCredential } from "./local-credential.js";
import { mintPairingTicket, rotatePairingTicketKey } from "./pairing-tickets.js";
import { claimSecretsDirectory, SECRET_FILE_NAMES, secretFilePath } from "./secret-files.js";
import { listPairedDevices, revokePairedDevices, SessionTokenStore } from "./session-tokens.js";

const dirs: string[] = [];
function root(): { paseoHome: string; secrets: string } {
  const dir = mkdtempSync(path.join(tmpdir(), "paseo-secret-files-"));
  dirs.push(dir);
  const paseoHome = path.join(dir, "paseo");
  mkdirSync(paseoHome);
  return { paseoHome, secrets: path.join(dir, "secrets") };
}
afterEach(() => {
  vi.unstubAllEnvs();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const mode = (p: string) => (statSync(p).mode & 0o777).toString(8);

/** What `dinobot data migrate` leaves: the files in secrets/, a relative symlink at each old path. */
function migrate(paseoHome: string, secrets: string): void {
  mkdirSync(secrets, { recursive: true, mode: 0o700 });
  for (const name of SECRET_FILE_NAMES) {
    const old = path.join(paseoHome, name);
    try {
      renameSync(old, path.join(secrets, name));
    } catch {
      continue;
    }
    symlinkSync(path.relative(paseoHome, path.join(secrets, name)), old);
  }
}

/** Publishes a credential and leaves its file behind, as a killed daemon does. -> the token */
function publishAndDie(paseoHome: string): string {
  const credential = publishLocalCredential(paseoHome);
  credential.withdraw();
  writeFileSync(secretFilePath(paseoHome, "local-credential"), credential.token, { mode: 0o600 });
  return credential.token;
}

describe("secret files", () => {
  test("with PASEO_SECRETS_DIR, a fresh daemon writes every secret there (0700 folder, 0600 files), none in PASEO_HOME", async () => {
    const { paseoHome, secrets } = root();
    vi.stubEnv("PASEO_SECRETS_DIR", secrets);
    await loadOrCreateDaemonKeyPair(paseoHome);
    stableDaemonPasswordHash("pw", secretFilePath(paseoHome, "daemon-password-hash"));
    mintPairingTicket(paseoHome);
    const credential = publishLocalCredential(paseoHome);
    revokePairedDevices(paseoHome, ["phone"]);
    const store = new SessionTokenStore({
      getPasswordHash: () => "h",
      persistPath: secretFilePath(paseoHome, "session-tokens.json"),
    });
    expect(store).toBeDefined();
    expect(mode(secrets)).toBe("700");
    for (const name of [
      "daemon-keypair.json",
      "daemon-password-hash",
      "pairing-ticket-key",
      "local-credential",
      "revoked-devices.json",
      "session-tokens.json",
    ]) {
      expect(mode(path.join(secrets, name)), name).toBe("600");
      expect(() => lstatSync(path.join(paseoHome, name)), name).toThrow();
    }
    credential.withdraw();
  });

  test("after the migration, the same key and tokens load from secrets/; writes keep the old paths as symlinks", async () => {
    const { paseoHome, secrets } = root();
    const key = await loadOrCreateDaemonKeyPair(paseoHome);
    let credential = publishAndDie(paseoHome);
    const store = new SessionTokenStore({
      getPasswordHash: () => "h",
      persistPath: secretFilePath(paseoHome, "session-tokens.json"),
    });
    const tokenFile = readFileSync(path.join(paseoHome, "session-tokens.json"), "utf8");
    expect(store).toBeDefined();
    mintPairingTicket(paseoHome);
    revokePairedDevices(paseoHome, ["old-phone"]);
    migrate(paseoHome, secrets);

    // A process with the variable (the daemon) and one without (an older CLI): both see the files.
    for (const env of [secrets, undefined]) {
      if (env) vi.stubEnv("PASEO_SECRETS_DIR", env);
      else vi.unstubAllEnvs();
      expect((await loadOrCreateDaemonKeyPair(paseoHome)).publicKeyB64).toBe(key.publicKeyB64);
      expect(readLocalCredential(paseoHome)).toBe(credential);
      expect(readFileSync(secretFilePath(paseoHome, "session-tokens.json"), "utf8")).toBe(
        tokenFile,
      );
      rotatePairingTicketKey(paseoHome);
      mintPairingTicket(paseoHome);
      revokePairedDevices(paseoHome, "all");
      credential = publishAndDie(paseoHome);
      expect(listPairedDevices(paseoHome)).toEqual([]);
      for (const name of [
        "pairing-ticket-key",
        "revoked-devices.json",
        "local-credential",
        "daemon-keypair.json",
      ]) {
        const old = path.join(paseoHome, name);
        expect(lstatSync(old).isSymbolicLink(), name).toBe(true);
        expect(readlinkSync(old)).toBe(path.join("..", "secrets", name));
        expect(lstatSync(path.join(secrets, name)).isFile(), name).toBe(true);
      }
    }
  });

  test("PASEO_SECRETS_DIR set before the files are moved: they are used where they are", async () => {
    const { paseoHome, secrets } = root();
    const key = await loadOrCreateDaemonKeyPair(paseoHome);
    vi.stubEnv("PASEO_SECRETS_DIR", secrets);
    expect(secretFilePath(paseoHome, "daemon-keypair.json")).toBe(
      path.join(paseoHome, "daemon-keypair.json"),
    );
    expect((await loadOrCreateDaemonKeyPair(paseoHome)).publicKeyB64).toBe(key.publicKeyB64);
  });

  test("without the variable and without a link: PASEO_HOME, as upstream", () => {
    const { paseoHome } = root();
    writeFileSync(path.join(paseoHome, "push-tokens.json"), "{}");
    expect(secretFilePath(paseoHome, "push-tokens.json")).toBe(
      path.join(paseoHome, "push-tokens.json"),
    );
  });
});

describe("secrets folder owner", () => {
  function twoHomes() {
    const { paseoHome, secrets } = root();
    const other = path.join(path.dirname(paseoHome), "other");
    mkdirSync(other);
    return { a: paseoHome, b: other, secrets, env: { PASEO_SECRETS_DIR: secrets } };
  }

  test("the first home to start owns the folder; another home is refused and writes nothing", () => {
    const { a, b, secrets, env } = twoHomes();
    claimSecretsDirectory(a, env);
    expect(mode(path.join(secrets, "owner-home"))).toBe("600");
    expect(() => claimSecretsDirectory(b, env)).toThrow(/belongs to the daemon of .*paseo/);
    claimSecretsDirectory(a, env);
    expect(readFileSync(path.join(secrets, "owner-home"), "utf8").trim()).toBe(realpathSync(a));
  });

  test("secrets from before the owner was recorded go to a home that has run, not to a new one", () => {
    const { a, b, secrets, env } = twoHomes();
    mkdirSync(secrets);
    writeFileSync(path.join(secrets, "daemon-keypair.json"), "{}");
    writeFileSync(path.join(a, "server-id"), "srv_a");
    expect(() => claimSecretsDirectory(b, env)).toThrow(/already holds another daemon's secrets/);
    claimSecretsDirectory(a, env);
    expect(() => claimSecretsDirectory(b, env)).toThrow(/belongs to/);
  });

  test("a moved home keeps its folder; the folder of a deleted home is free", () => {
    const { a, b, secrets, env } = twoHomes();
    claimSecretsDirectory(a, env);
    const moved = `${a}-moved`;
    renameSync(a, moved);
    symlinkSync(moved, a);
    claimSecretsDirectory(moved, env);
    expect(() => claimSecretsDirectory(b, env)).toThrow(/belongs to/);
    rmSync(a);
    claimSecretsDirectory(b, env);
    expect(readFileSync(path.join(secrets, "owner-home"), "utf8").trim()).toBe(realpathSync(b));
  });

  test("a folder reached only by the links of a migrated home is owned too; plain homes are left alone", async () => {
    const { a, b, secrets, env } = twoHomes();
    writeFileSync(path.join(a, "server-id"), "srv_a");
    await loadOrCreateDaemonKeyPair(a);
    migrate(a, secrets);
    claimSecretsDirectory(a, {});
    expect(() => claimSecretsDirectory(b, env)).toThrow(/belongs to/);
    claimSecretsDirectory(b, {});
    expect(() => lstatSync(path.join(b, "owner-home"))).toThrow();
  });
});
