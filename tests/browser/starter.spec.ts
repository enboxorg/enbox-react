import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { brotliCompressSync } from 'node:zlib';
import { expect, test } from '@playwright/test';

const appName = process.env.ENBOX_STARTER_APP_NAME ?? 'my-dapp';

test('development entrypoint boots under its app worker', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.goto('http://127.0.0.1:4174/');
  await expect(page.getByRole('heading', { name: appName, exact: true })).toBeVisible({ timeout: 20_000 });
  await expect(page.getByRole('button', { name: 'Connect wallet' })).toBeEnabled({ timeout: 20_000 });
  await expect(page.getByRole('alert')).toHaveCount(0);
  expect(await page.evaluate(async () => ({
    scope: (await navigator.serviceWorker.ready).scope,
    controller: navigator.serviceWorker.controller?.scriptURL,
  }))).toEqual({
    scope: 'http://127.0.0.1:4174/',
    controller: 'http://127.0.0.1:4174/src/sw.ts?worker_file&type=module',
  });
  expect(errors).toEqual([]);
});

test('production worker updates its offline shell without deleting other caches', async ({ page, context }) => {
  test.setTimeout(90_000);
  const errors: string[] = [];
  const starterDirectory = process.env.ENBOX_STARTER_DIR!;
  const indexPath = join(starterDirectory, 'index.html');
  const originalIndex = readFileSync(indexPath, 'utf8');
  page.on('pageerror', (error) => errors.push(error.message));
  try {
    await page.goto('/');
    await expect(page.getByRole('heading', { name: appName, exact: true })).toBeVisible({ timeout: 20_000 });
    await expect(page).toHaveTitle(appName);
    await expect(page.getByRole('button', { name: 'Connect wallet' })).toBeEnabled({ timeout: 20_000 });
    await expect(page.getByRole('alert')).toHaveCount(0);
    expect(await page.evaluate(() => navigator.serviceWorker.controller?.scriptURL)).toContain('/sw.js');
    await page.screenshot({
      path: fileURLToPath(new URL('../../.artifacts/starter-home.png', import.meta.url)),
      fullPage: true,
    });
    const cachePrefix = await page.evaluate(async () => {
      const registration = await navigator.serviceWorker.ready;
      for (const name of ['starter-unrelated', 'drl']) {
        const cache = await caches.open(name);
        await cache.put('/__cache-retention__', new Response(name));
      }
      return `enbox-shell:${registration.scope}:`;
    });
    const previousCaches = await page.evaluate(async (prefix) =>
      (await caches.keys()).filter((name) => name.startsWith(prefix)), cachePrefix);
    expect(previousCaches).toHaveLength(1);

    // Changing only HTML must replace the cached shell even when asset hashes stay the same.
    writeFileSync(indexPath, originalIndex.replace('</head>',
      '<meta name="starter-cache-revision" content="updated" />\n  </head>'));
    execFileSync('npm', ['run', 'build'], { cwd: starterDirectory, stdio: 'inherit' });
    await page.evaluate(async () => {
      const registration = await navigator.serviceWorker.ready;
      const previousController = navigator.serviceWorker.controller;
      const changed = new Promise<void>((resolve) => {
        const onChange = (): void => {
          if (navigator.serviceWorker.controller === previousController) return;
          navigator.serviceWorker.removeEventListener('controllerchange', onChange);
          resolve();
        };
        navigator.serviceWorker.addEventListener('controllerchange', onChange);
      });
      await registration.update();
      await changed;
    });
    await expect.poll(() => page.evaluate(async (prefix) =>
      (await caches.keys()).filter((name) => name.startsWith(prefix)), cachePrefix)).not.toContain(previousCaches[0]);
    const updatedCaches = await page.evaluate(async (prefix) =>
      (await caches.keys()).filter((name) => name.startsWith(prefix)), cachePrefix);
    expect(updatedCaches).toHaveLength(1);
    expect(updatedCaches[0]).not.toBe(previousCaches[0]);
    expect(await page.evaluate(async () => Promise.all(['starter-unrelated', 'drl'].map(async (name) => {
      const response = await (await caches.open(name)).match('/__cache-retention__');
      return response?.text();
    })))).toEqual(['starter-unrelated', 'drl']);

    await context.setOffline(true);
    await page.reload();
    await expect(page.locator('meta[name="starter-cache-revision"]')).toHaveAttribute('content', 'updated');
    await expect(page.getByRole('heading', { name: appName, exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Connect wallet' })).toBeEnabled({ timeout: 20_000 });
    await expect(page.getByRole('alert')).toHaveCount(0);
    expect(await page.evaluate(() => navigator.serviceWorker.controller?.scriptURL)).toContain('/sw.js');
    expect(errors).toEqual([]);
  } finally {
    writeFileSync(indexPath, originalIndex);
    await context.setOffline(false);
  }
});

test('production worker survives online and offline reloads when /index.html redirects 308 to /', async ({ page, context }) => {
  test.setTimeout(60_000);
  const errors: string[] = [];
  const distDir = join(process.env.ENBOX_STARTER_DIR!, 'dist');
  page.on('pageerror', (error) => errors.push(error.message));

  const server = createServer((req, res) => {
    const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
    if (pathname === '/index.html') {
      res.writeHead(308, { Location: '/' });
      res.end();
      return;
    }
    const rel = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
    const mime = rel.endsWith('.html') ? 'text/html; charset=utf-8'
      : rel.endsWith('.js') ? 'application/javascript; charset=utf-8'
      : rel.endsWith('.css') ? 'text/css; charset=utf-8'
      : 'application/octet-stream';
    try {
      const body = readFileSync(join(distDir, rel));
      if (rel === 'index.html') {
        const compressed = brotliCompressSync(body);
        res.writeHead(200, {
          'Content-Type': mime,
          'Content-Encoding': 'br',
          'Content-Length': String(compressed.byteLength),
        });
        res.end(compressed);
      } else {
        res.writeHead(200, { 'Content-Type': mime });
        res.end(body);
      }
    } catch {
      res.writeHead(404);
      res.end('Not found');
    }
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  const origin = `http://127.0.0.1:${port}`;

  try {
    await page.goto(`${origin}/`);
    await expect(page.getByRole('heading', { name: appName, exact: true })).toBeVisible({ timeout: 20_000 });
    await expect(page.getByRole('button', { name: 'Connect wallet' })).toBeEnabled({ timeout: 20_000 });
    expect(await page.evaluate(async () => {
      await navigator.serviceWorker.ready;
      return navigator.serviceWorker.controller?.scriptURL;
    })).toBe(`${origin}/sw.js`);

    // Verify cached index.html stripped redirected + stale compressed headers.
    const cachedMeta = await page.evaluate(async () => {
      const names = await caches.keys();
      const shellName = names.find((name) => name.startsWith('enbox-shell:'));
      const cache = shellName ? await caches.open(shellName) : undefined;
      const entry = await cache?.match(new URL('index.html', location.href).href);
      return entry
        ? {
            redirected: entry.redirected,
            contentEncoding: entry.headers.get('content-encoding'),
            contentLength: entry.headers.get('content-length'),
            contentType: entry.headers.get('content-type'),
          }
        : null;
    });
    expect(cachedMeta).toEqual({
      redirected: false,
      contentEncoding: null,
      contentLength: null,
      contentType: 'text/html; charset=utf-8',
    });

    // Online reload must not fail with net::ERR_FAILED from a redirected cached index.html.
    await page.reload();
    await expect(page.getByRole('heading', { name: appName, exact: true })).toBeVisible({ timeout: 20_000 });
    await expect(page.getByRole('button', { name: 'Connect wallet' })).toBeEnabled({ timeout: 20_000 });

    // Offline reload must also serve the stripped non-redirected cached index.html cleanly.
    await context.setOffline(true);
    await page.reload();
    await expect(page.getByRole('heading', { name: appName, exact: true })).toBeVisible({ timeout: 20_000 });
    await expect(page.getByRole('button', { name: 'Connect wallet' })).toBeEnabled({ timeout: 20_000 });
    expect(errors).toEqual([]);
  } finally {
    await context.setOffline(false);
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
