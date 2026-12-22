// Link control inside the lab's client container (root, NET_ADMIN): a blackout in both directions on
// eth0. Egress: the netem qdisc gets loss 100%; ingress: a matchall drop filter on clsact (which a
// deterministic-loss profile already has for its egress drop, see shaping() in lab.mjs). up()
// restores both and removes only the drop filter.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

const sh = (cmd) => execFileSync("bash", ["-c", cmd], { encoding: "utf8" });

export function netBytes() {
  const rd = (f) => Number(readFileSync(`/sys/class/net/eth0/statistics/${f}`, "utf8"));
  return { rx: rd("rx_bytes"), tx: rd("tx_bytes") };
}

export function tcLink(netem) {
  let isDown = false;
  return {
    down() {
      if (isDown) return;
      sh(`tc qdisc change dev eth0 root netem ${netem.replace(/loss \S+/g, "")} loss 100% limit 10000`);
      sh("tc qdisc add dev eth0 clsact 2>/dev/null || true");
      sh("tc filter add dev eth0 ingress protocol all prio 1 matchall action drop");
      isDown = true;
    },
    up() {
      if (!isDown) return;
      sh(`tc qdisc change dev eth0 root netem ${netem} limit 10000`);
      sh("tc filter del dev eth0 ingress prio 1");
      isDown = false;
    },
    // Optional (J16): the client's TCP connections to `host` die while the link stays up, as after
    // a NAT mapping expires or the daemon restarts (ss -K: SOCK_DESTROY, needs NET_ADMIN). Returns
    // how many sockets it killed.
    reset(host) {
      const out = sh(`ss -K -t -n state established dst ${host}`);
      return out.split("\n").filter((l) => l.includes(host)).length;
    },
  };
}
