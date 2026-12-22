import type { BrowserContext, Request, Route } from "@playwright/test";

// Browser e2e runs must not need the public internet: a short outage on the test host once failed
// a merge because a spec opened https://example.com/ in a new tab. Every request a test's browser
// context makes to a non-local host is caught here. A URL the spec registered with
// `externalPages.serve(url)` gets a small local page, so the spec still asserts the exact URL the
// app opened. Anything else is aborted, a page that navigated to it is closed (so a wait on it
// fails at once instead of at the test timeout), and the test fails with the URLs it tried.
// The route is on the context, so it also covers popups and new tabs.

export interface ExternalPages {
  /** Serve a local stand-in page for this exact URL (the fragment is ignored). */
  serve(url: string): void;
}

export interface ExternalNetworkGuard {
  pages: ExternalPages;
  /** The non-local URLs the test tried to load without serving them first. */
  blocked(): string[];
}

const LOCAL_HOSTNAMES = new Set(["localhost", "127.0.0.1", "[::1]", "0.0.0.0"]);

function isLocalHostname(hostname: string): boolean {
  return (
    LOCAL_HOSTNAMES.has(hostname) || hostname.endsWith(".localhost") || hostname.startsWith("127.")
  );
}

export function isExternalUrl(url: URL): boolean {
  return (url.protocol === "http:" || url.protocol === "https:") && !isLocalHostname(url.hostname);
}

function withoutFragment(url: string): string {
  const parsed = new URL(url);
  parsed.hash = "";
  return parsed.toString();
}

function escapeHtml(text: string): string {
  return text.replace(/[&<>"]/g, (char) => `&#${char.charCodeAt(0)};`);
}

function standInPage(url: string): string {
  const safe = escapeHtml(url);
  return `<!doctype html><html><head><meta charset="utf-8"><title>E2E stand-in: ${safe}</title></head><body><p>Local stand-in page for ${safe}</p></body></html>`;
}

async function closeNavigatingPage(request: Request): Promise<void> {
  if (!request.isNavigationRequest()) return;
  const frame = request.frame();
  if (frame.parentFrame()) return;
  await frame
    .page()
    .close()
    .catch(() => undefined);
}

export async function installExternalNetworkGuard(
  context: BrowserContext,
): Promise<ExternalNetworkGuard> {
  const served = new Set<string>();
  const blocked: string[] = [];

  await context.route(
    (url) => isExternalUrl(url),
    async (route: Route) => {
      const request = route.request();
      const url = request.url();
      if (served.has(withoutFragment(url))) {
        await route.fulfill({ status: 200, contentType: "text/html", body: standInPage(url) });
        return;
      }
      blocked.push(`${request.method()} ${url}`);
      await route.abort("blockedbyclient");
      await closeNavigatingPage(request);
    },
  );

  return {
    pages: {
      serve(url) {
        served.add(withoutFragment(url));
      },
    },
    blocked: () => [...blocked],
  };
}

export function externalNetworkViolation(blocked: string[]): string {
  return [
    "This test tried to reach the public internet. Browser e2e tests must not depend on it.",
    ...blocked.map((entry) => `  ${entry}`),
    "Serve a local stand-in with the externalPages fixture: externalPages.serve(url)",
    "(e2e/support/helpers/external-network.ts).",
  ].join("\n");
}
