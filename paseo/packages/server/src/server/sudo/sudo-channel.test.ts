import { describe, expect, it } from "vitest";
import { classifySudoChannel, type SudoChannelFacts } from "./sudo-channel.js";

function facts(overrides: Partial<SudoChannelFacts>): SudoChannelFacts {
  return {
    method: "password",
    transport: "direct",
    peer: "external",
    directE2ee: false,
    plugin: false,
    ...overrides,
  };
}

describe("classifySudoChannel", () => {
  it("lets the local-credential CLI ask, never answer", () => {
    expect(classifySudoChannel(facts({ method: "localCredential", peer: "local_ipc" }))).toEqual({
      role: "local",
      encrypted: true,
    });
  });

  it("treats the phone over direct E2EE as the app, encrypted", () => {
    for (const method of ["password", "sessionToken", "pairingTicket"] as const) {
      expect(classifySudoChannel(facts({ method, directE2ee: true }))).toEqual({
        role: "app",
        encrypted: true,
      });
    }
  });

  it("treats the relay as the app, encrypted", () => {
    expect(classifySudoChannel(facts({ method: "relay", transport: "relay" }))).toEqual({
      role: "app",
      encrypted: true,
    });
  });

  it("marks a plaintext socket from another machine as unencrypted (approve is refused)", () => {
    expect(classifySudoChannel(facts({ method: "sessionToken" }))).toEqual({
      role: "app",
      encrypted: false,
    });
  });

  it("treats a password client on this machine (the web app on the host) as the app", () => {
    expect(classifySudoChannel(facts({ method: "password", peer: "loopback" }))).toEqual({
      role: "app",
      encrypted: true,
    });
  });

  it("on a host without a password, a same-machine plaintext socket is local, an E2EE one the app", () => {
    expect(classifySudoChannel(facts({ method: "open", peer: "loopback" })).role).toBe("local");
    expect(classifySudoChannel(facts({ method: "open", directE2ee: true })).role).toBe("app");
    expect(classifySudoChannel(facts({ method: "preadmitted", peer: "local_ipc" })).role).toBe(
      "local",
    );
  });

  it("gives plugins and Hub sessions no role", () => {
    expect(classifySudoChannel(facts({ method: "localCredential", plugin: true })).role).toBe(
      "none",
    );
    expect(classifySudoChannel(facts({ method: "password", transport: "hub" })).role).toBe("none");
  });
});
