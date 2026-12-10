// Service worker for the daemon-served web UI (R6): makes it an installable PWA whose shell opens
// even when the network is gone. It caches the app shell and hashed build files only.
// It never touches the daemon's live traffic: WebSocket upgrades do not pass through a service
// worker, and /api/, /mcp/ and /public/ go straight to the network.
// Bump SHELL_CACHE when the caching rules change; hashed files take care of app updates.
const SHELL_CACHE = "shell-v1";
const SHELL_URL = "/";
const LIVE_PREFIXES = ["/api/", "/mcp/", "/public/"];
const HASHED_FILE = /[-.][0-9a-f]{16,}[-.]/i;

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches
      .open(SHELL_CACHE)
      .then((cache) => cache.add(new Request(SHELL_URL, { cache: "no-store" })))
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(keys.filter((key) => key !== SHELL_CACHE).map((key) => caches.delete(key))),
      )
      .then(() => self.clients.claim()),
  );
});

self.addEventListener("fetch", (event) => {
  const request = event.request;
  if (request.method !== "GET") return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  if (
    LIVE_PREFIXES.some(
      (prefix) => url.pathname === prefix.slice(0, -1) || url.pathname.startsWith(prefix),
    )
  ) {
    return;
  }
  if (request.mode === "navigate") {
    event.respondWith(networkFirstShell(request));
    return;
  }
  if (HASHED_FILE.test(url.pathname.split("/").pop() ?? "")) {
    event.respondWith(cacheFirst(request));
  }
});

// Pages: always the daemon's current index.html (it carries the connection hint), the cached copy
// only when the daemon cannot be reached.
async function networkFirstShell(request) {
  const cache = await caches.open(SHELL_CACHE);
  try {
    const response = await fetch(request);
    if (response.ok) await cache.put(SHELL_URL, response.clone());
    return response;
  } catch (error) {
    const cached = await cache.match(SHELL_URL);
    if (cached) return cached;
    throw error;
  }
}

// Content-hashed build files never change under the same name.
async function cacheFirst(request) {
  const cache = await caches.open(SHELL_CACHE);
  const cached = await cache.match(request);
  if (cached) return cached;
  const response = await fetch(request);
  if (response.ok) await cache.put(request, response.clone());
  return response;
}
