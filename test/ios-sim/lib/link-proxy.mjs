// The simulator's "link": a TCP proxy between the app and the daemon on the Mac.
// down(): a blackout. Every byte in flight is held (both directions are paused, so TCP backpressure
// holds the data, as a link losing every packet makes TCP retransmit) and new connections are
// accepted but not forwarded. up(): everything resumes. Nothing is dropped by the proxy itself;
// whether the app's sockets survive the blackout is the app's and daemon's business (heartbeats).
// cut(): resets every open connection (a hard drop), for journeys that want one. held: how many
// connections opened while down are waiting (with down + cut: the app is reconnecting, for certain).
import net from "node:net";

export function startLinkProxy({ listenPort = 0, host = "127.0.0.1", targetPort, targetHost = "127.0.0.1" }) {
  let isUp = true;
  const pairs = new Set();
  const held = [];

  function bridge(client) {
    const upstream = net.connect(targetPort, targetHost);
    const pair = { client, upstream };
    pairs.add(pair);
    client.pipe(upstream);
    upstream.pipe(client);
    const end = () => {
      pairs.delete(pair);
      client.destroy();
      upstream.destroy();
    };
    client.on("error", end).on("close", end);
    upstream.on("error", end).on("close", end);
    if (!isUp) pausePair(pair);
  }
  function pausePair(p) {
    p.client.unpipe(p.upstream); p.upstream.unpipe(p.client);
    p.client.pause(); p.upstream.pause();
  }
  function resumePair(p) {
    p.client.pipe(p.upstream); p.upstream.pipe(p.client);
  }

  const server = net.createServer((client) => {
    client.setNoDelay(true);
    if (isUp) bridge(client);
    else {
      client.pause();
      held.push(client);
      client.on("error", () => {});
    }
  });

  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(listenPort, host, () => {
      const port = server.address().port;
      resolve({
        port,
        get isUp() { return isUp; },
        get connections() { return pairs.size; },
        /** Connections opened while down, held unforwarded (the app trying to reconnect). */
        get held() { return held.filter((c) => !c.destroyed).length; },
        down() {
          if (!isUp) return;
          isUp = false;
          for (const p of pairs) pausePair(p);
        },
        up() {
          if (isUp) return;
          isUp = true;
          for (const p of pairs) resumePair(p);
          for (const c of held.splice(0)) if (!c.destroyed) { c.resume(); bridge(c); }
        },
        cut() {
          for (const p of [...pairs]) { p.client.resetAndDestroy(); p.upstream.destroy(); }
        },
        close() {
          for (const p of [...pairs]) { p.client.destroy(); p.upstream.destroy(); }
          for (const c of held.splice(0)) c.destroy();
          return new Promise((r) => server.close(() => r()));
        },
      });
    });
  });
}
