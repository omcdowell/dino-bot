// `dinobot doctor`'s "password" line: the status request must be one the daemon answers, also when
// it takes no password over plain HTTP.   node --test test/doctor-password.test.mjs
import assert from "node:assert/strict";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { passwordCheck, statusBearer } from "../lib/doctor.mjs";

const tmp = join(dirname(fileURLToPath(import.meta.url)), "..", ".test-tmp-doctor-password");
const hints = { restart: "restart it", envFile: "daemon.env" };
const answered = { code: 200, body: { serverId: "srv_1" } };

describe("doctor password", () => {
  before(() => {
    rmSync(tmp, { recursive: true, force: true });
    mkdirSync(join(tmp, "secrets"), { recursive: true });
    writeFileSync(join(tmp, "secrets", "local-credential"), "local-token\n");
  });
  after(() => rmSync(tmp, { recursive: true, force: true }));

  it("sends the password by default", () => {
    assert.deepEqual(statusBearer({ PASEO_PASSWORD: "pw" }, tmp), { bearer: "pw", by: "password" });
    assert.equal(statusBearer({ PASEO_PASSWORD: "pw", PASEO_TRUST_LOOPBACK: "false" }, tmp).bearer, "pw");
    assert.deepEqual(passwordCheck(answered, "password", hints), { status: "ok", detail: "accepted (server srv_1)" });
    assert.match(passwordCheck({ code: 401 }, "password", hints).detail, /refused the password/);
  });

  it("loopback not trusted: sends the local credential, never the password, and says so", () => {
    const denv = { PASEO_PASSWORD: "pw", PASEO_DIRECT_E2EE: "required", PASEO_TRUST_LOOPBACK: "false", PASEO_SECRETS_DIR: join(tmp, "secrets") };
    assert.deepEqual(statusBearer(denv, tmp), { bearer: "local-token", by: "local credential" });
    const line = passwordCheck(answered, "local credential", hints);
    assert.equal(line.status, "ok");
    assert.match(line.detail, /password not tested/);
    assert.deepEqual(statusBearer({ ...denv, PASEO_SECRETS_DIR: join(tmp, "none") }, tmp), { bearer: null, by: "local credential" });
  });
});
