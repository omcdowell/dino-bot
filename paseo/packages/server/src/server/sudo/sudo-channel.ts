import type { AdmissionMethod } from "../session-admission-auth.js";

/**
 * Who may do what with sudo requests, decided per socket from how its hello proved itself:
 *
 * - "local": a process on this machine that holds the local credential (the `paseo` CLI the
 *   askpass helper runs), or any same-machine plaintext socket on a host without a password.
 *   May ask; may never answer. The answer must come from a person in the app.
 * - "app": a client that proved the daemon password, a session/device token, a pairing ticket,
 *   or came through the relay. May answer; never asks.
 * - "none": plugin subprocesses and Hub sessions. Neither.
 *
 * `encrypted`: the socket is end-to-end encrypted (direct E2EE or the relay) or never leaves this
 * machine. An approval carries the password, so it is accepted only on such a socket.
 */
export type SudoRole = "local" | "app" | "none";

export interface SudoChannel {
  role: SudoRole;
  encrypted: boolean;
}

export interface SudoChannelFacts {
  /** How the socket was admitted; "preadmitted" for in-process sockets (plugins, the Hub). */
  method: AdmissionMethod | "preadmitted";
  transport: "direct" | "relay" | "hub";
  peer: "loopback" | "local_ipc" | "external";
  /** Direct E2EE (Noise) socket. */
  directE2ee: boolean;
  plugin: boolean;
}

export const NO_SUDO_CHANNEL: SudoChannel = { role: "none", encrypted: false };

export function classifySudoChannel(facts: SudoChannelFacts): SudoChannel {
  const sameMachine = facts.transport === "direct" && facts.peer !== "external";
  const encrypted = facts.transport === "relay" || facts.directE2ee || sameMachine;
  if (facts.plugin || facts.transport === "hub") return { role: "none", encrypted };
  if (facts.method === "localCredential") return { role: "local", encrypted };
  if (facts.method === "open" || facts.method === "preadmitted") {
    // No password on the host (or a header credential): a same-machine plaintext socket is a
    // local process; anything else is the app.
    if (sameMachine && !facts.directE2ee) return { role: "local", encrypted };
    return { role: "app", encrypted };
  }
  return { role: "app", encrypted };
}
