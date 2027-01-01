/// <reference lib="webworker" />
import { activatePolyfills } from '@enbox/browser';

declare let self: ServiceWorkerGlobalScope;
declare const __APP_SHELL__: { version: string; files: string[] };

async function stripRedirect(response: Response): Promise<Response> {
  if (!response.redirected) return response;
  const headers = new Headers(response.headers);
  headers.delete('content-encoding');
  headers.delete('content-length');
  return new Response(await response.arrayBuffer(), {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

async function precacheShell(cache: Cache, urls: readonly string[]): Promise<void> {
  await Promise.all(
    urls.map(async (url) => {
      const response = await fetch(new Request(url, { cache: 'reload' }));
      if (!response.ok) {
        throw new Error(`Failed to precache ${url}: ${response.status} ${response.statusText}`);
      }
      await cache.put(url, await stripRedirect(response));
    }),
  );
}

// Vite injects only production outputs; development uses its live module server.
if (import.meta.env.PROD) {
  const shell = __APP_SHELL__;
  const prefix = `enbox-shell:${self.registration.scope}:`;
  const cacheName = `${prefix}${shell.version}`;
  const root = new URL(self.registration.scope);
  const index = new URL('index.html', root);
  const files = shell.files.map((file) => new URL(file, self.registration.scope).href);

  self.addEventListener('install', (event) => {
    event.waitUntil(caches.open(cacheName).then((cache) => precacheShell(cache, files)));
  });
  self.addEventListener('activate', (event) => {
    event.waitUntil(caches.keys().then((names) => Promise.all(
      names.filter((name) => name.startsWith(prefix) && name !== cacheName).map((name) => caches.delete(name)),
    )));
  });
  self.addEventListener('fetch', (event) => {
    if (event.request.method !== 'GET') return;
    const url = new URL(event.request.url);
    // This starter has no router: leave other navigation and API routes alone.
    const isIndex = event.request.mode === 'navigate' && url.origin === index.origin &&
      (url.pathname === index.pathname || url.pathname === root.pathname);
    const target = isIndex ? index.href : url.href;
    if (files.includes(target)) {
      event.respondWith(caches.open(cacheName).then(async (cache) => {
        const response = await cache.match(target) ?? await fetch(event.request);
        return isIndex ? stripRedirect(response) : response;
      }));
    }
  });
}

// This starter activates updates immediately. Apps with an update prompt should
// call skipWaiting only after the user accepts and pending edits are persisted.
self.addEventListener('install', (event) => { event.waitUntil(self.skipWaiting()); });
// Keep default DRL caching off for private data; pass `onCacheCheck` only to opt in public DRLs.
activatePolyfills();
