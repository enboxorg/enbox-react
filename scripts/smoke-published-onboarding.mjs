import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium, expect } from '@playwright/test';
import { JSDOM } from 'jsdom';

const root = fileURLToPath(new URL('../', import.meta.url));
const artifactsDir = join(root, '.artifacts');
const DEV_WALLET_URL = 'https://dev-wallet.enbox.id';
const WALLET_PIN = '1234';
const DEV_PRIMARY_PORT = 4175;
const DEV_FRESH_PORT = 4176;
const PROD_PREVIEW_PORT = 4177;

export async function loadAppEsmModule(directory, specifier) {
  const entryUrl = execFileSync(
    process.execPath,
    ['--input-type=module', '-e', 'process.stdout.write(import.meta.resolve(process.argv[1]))', specifier],
    { cwd: directory, encoding: 'utf8' },
  ).trim();
  return import(entryUrl);
}

async function startServer(command, args, cwd, url) {
  const logs = [];
  const child = spawn(command, args, {
    cwd,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const record = (chunk) => {
    logs.push(chunk.toString('utf8'));
    if (logs.length > 40) logs.shift();
  };
  child.stdout.on('data', record);
  child.stderr.on('data', record);

  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(`Server "${command} ${args.join(' ')}" exited early (${child.exitCode}):\n${logs.join('')}`);
    }
    try {
      const response = await fetch(url);
      if (response.ok) {
        return {
          url,
          async stop() {
            if (child.exitCode !== null) return;
            child.kill('SIGTERM');
            await new Promise((done) => {
              const killTimer = setTimeout(() => {
                if (child.exitCode === null) child.kill('SIGKILL');
                done();
              }, 3_000);
              child.once('exit', () => {
                clearTimeout(killTimer);
                done();
              });
            });
          },
        };
      }
    } catch {
      // Server not ready yet.
    }
    await new Promise((done) => setTimeout(done, 250));
  }

  child.kill('SIGKILL');
  throw new Error(`Timed out waiting for ${url}:\n${logs.join('')}`);
}

async function enterPin(popup, pin) {
  await expect(popup.getByLabel('PIN digit 1')).toBeVisible({ timeout: 15_000 });
  for (let index = 0; index < pin.length; index++) {
    await popup.getByLabel(`PIN digit ${index + 1}`).fill(pin[index]);
  }
}

async function approveInDevWalletPopup(popup, { expectOnboarding }) {
  await popup.waitForLoadState('domcontentloaded');
  assert.equal(new URL(popup.url()).origin, DEV_WALLET_URL,
    `Expected dev wallet popup at ${DEV_WALLET_URL}, got ${popup.url()}.`);

  if (expectOnboarding) {
    const createButton = popup.getByRole('button', { name: /Create wallet & connect/i });
    await expect(createButton).toBeVisible({ timeout: 30_000 });
    await expect(popup.getByLabel('Storage invite code')).toHaveCount(0);
    await expect(popup.getByText(/Enbox Node storage invite/i)).toHaveCount(0);
    await createButton.click();

    await expect(popup.getByText('Create a PIN for your new wallet')).toBeVisible({ timeout: 15_000 });
    await enterPin(popup, WALLET_PIN);
    await expect(popup.getByText('Confirm your PIN')).toBeVisible({ timeout: 15_000 });
    await enterPin(popup, WALLET_PIN);
  } else {
    const pinInput = popup.getByLabel('PIN digit 1');
    const approveButton = popup.getByRole('button', { name: /^Approve$/i });
    await expect(pinInput.or(approveButton)).toBeVisible({ timeout: 30_000 });
    if (await pinInput.isVisible()) {
      await enterPin(popup, WALLET_PIN);
    }
    await expect(approveButton).toBeEnabled({ timeout: 30_000 });
    await approveButton.click();
  }

  const popupError = popup.getByRole('heading', { name: /Couldn't complete the request/i });
  const outcome = await new Promise((resolveOutcome, rejectOutcome) => {
    const timer = setTimeout(() => {
      rejectOutcome(new Error('Timed out waiting for dev wallet popup to finish.'));
    }, 60_000);
    const finish = (result) => {
      clearTimeout(timer);
      resolveOutcome(result);
    };
    if (popup.isClosed()) {
      finish('closed');
      return;
    }
    popup.once('close', () => finish('closed'));
    popupError.waitFor({ state: 'visible', timeout: 60_000 })
      .then(() => finish('error'))
      .catch(() => { /* Popup closed before an error appeared. */ });
  });

  if (outcome === 'error') {
    const detail = (await popup.locator('body').innerText()).trim();
    throw new Error(`Dev wallet popup reported an error:\n${detail}`);
  }
}

async function captureFailureScreenshots(context, label) {
  mkdirSync(artifactsDir, { recursive: true });
  const pages = context.pages();
  for (let index = 0; index < pages.length; index++) {
    const page = pages[index];
    if (page.isClosed()) continue;
    try {
      await page.screenshot({
        path: join(artifactsDir, `smoke-${label}-${index}.png`),
        fullPage: true,
      });
    } catch {
      // Best-effort diagnostics.
    }
  }
}

async function verifyDevServerOnboarding(browser, appDir) {
  const primaryUrl = `http://127.0.0.1:${DEV_PRIMARY_PORT}/`;
  const freshUrl = `http://127.0.0.1:${DEV_FRESH_PORT}/`;
  let primaryServer;
  let freshServer;
  let context;

  try {
    primaryServer = await startServer(
      'bun', ['run', 'dev', '--', '--host', '127.0.0.1', '--port', String(DEV_PRIMARY_PORT), '--strictPort'],
      appDir, primaryUrl,
    );
    freshServer = await startServer(
      'bun', ['run', 'dev', '--', '--host', '127.0.0.1', '--port', String(DEV_FRESH_PORT), '--strictPort'],
      appDir, freshUrl,
    );
    context = await browser.newContext({ viewport: { width: 1280, height: 900 } });

    const projectName = `Smoke Project ${Date.now()}`;
    const taskTitle = 'Smoke persisted task';

    // 1. First connection: dev wallet selected in browser mode with custom-wallet option available.
    const page = await context.newPage();
    await page.goto(primaryUrl);
    const connectButton = page.getByRole('button', { name: 'Connect wallet' });
    await expect(connectButton).toBeEnabled({ timeout: 20_000 });
    await connectButton.click();

    const openWalletButton = page.getByRole('button', { name: 'Open wallet window', exact: true });
    await expect(openWalletButton).toBeVisible({ timeout: 15_000 });
    await expect(page.getByText(/Scan with your phone['’]s camera/)).toHaveCount(0);
    await assertDefaultDevWalletPicker(page);

    const [popup] = await Promise.all([
      page.waitForEvent('popup', { timeout: 15_000 }),
      openWalletButton.click(),
    ]);
    await approveInDevWalletPopup(popup, { expectOnboarding: true });

    await expect(page.getByRole('button', { name: 'Disconnect', exact: true })).toBeVisible({ timeout: 60_000 });
    await expect(page.getByLabel('Project name', { exact: true })).toBeVisible({ timeout: 15_000 });

    // 2. Create a project and task, reload, and verify session restore + persistence.
    await page.getByLabel('Project name', { exact: true }).fill(projectName);
    await page.getByRole('button', { name: 'Create project', exact: true }).click();
    await expect(page.getByLabel('New task', { exact: true })).toBeVisible({ timeout: 15_000 });
    await page.getByLabel('New task', { exact: true }).fill(taskTitle);
    await page.getByRole('button', { name: 'Add task', exact: true }).click();
    await expect(page.getByRole('button', { name: `Open task ${taskTitle}`, exact: true })).toBeVisible({ timeout: 15_000 });

    await page.reload();
    await expect(page.getByRole('button', { name: 'Disconnect', exact: true })).toBeVisible({ timeout: 30_000 });
    const persistedProject = page.getByRole('button', { name: projectName, exact: true });
    await expect(persistedProject).toBeVisible({ timeout: 30_000 });
    await persistedProject.click();
    await expect(page.getByRole('button', { name: `Open task ${taskTitle}`, exact: true })).toBeVisible({ timeout: 30_000 });

    // 3. Connect a fresh dapp origin to the same wallet and verify the pre-existing
    //    task renders on first approval before any reload.
    const freshPage = await context.newPage();
    await freshPage.goto(freshUrl);
    const freshConnectButton = freshPage.getByRole('button', { name: 'Connect wallet' });
    await expect(freshConnectButton).toBeEnabled({ timeout: 20_000 });
    await freshConnectButton.click();

    const freshOpenButton = freshPage.getByRole('button', { name: 'Open wallet window', exact: true });
    await expect(freshOpenButton).toBeVisible({ timeout: 15_000 });
    const [freshPopup] = await Promise.all([
      freshPage.waitForEvent('popup', { timeout: 15_000 }),
      freshOpenButton.click(),
    ]);
    await approveInDevWalletPopup(freshPopup, { expectOnboarding: false });

    await expect(freshPage.getByRole('button', { name: 'Disconnect', exact: true })).toBeVisible({ timeout: 60_000 });
    const syncedProject = freshPage.getByRole('button', { name: projectName, exact: true });
    await expect(syncedProject).toBeVisible({ timeout: 60_000 });
    await syncedProject.click();
    await expect(freshPage.getByRole('button', { name: `Open task ${taskTitle}`, exact: true })).toBeVisible({ timeout: 30_000 });
    console.log('Dev server onboarding smoke passed.');
  } catch (error) {
    if (context) await captureFailureScreenshots(context, 'dev');
    throw error;
  } finally {
    await context?.close();
    await Promise.all([primaryServer?.stop(), freshServer?.stop()]);
  }
}

function readOptionalStorage(win, key) {
  try {
    return win[key];
  } catch {
    // Opaque origins (such as capacitor://localhost) disallow Web Storage.
    return undefined;
  }
}

async function withDomGlobals(dom, run) {
  const entries = [
    ['window', dom.window],
    ['document', dom.window.document],
    ['HTMLElement', dom.window.HTMLElement],
    ['localStorage', readOptionalStorage(dom.window, 'localStorage')],
    ['sessionStorage', readOptionalStorage(dom.window, 'sessionStorage')],
  ];
  const previous = entries.map(([key]) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]);
  try {
    for (const [key, value] of entries) {
      Object.defineProperty(globalThis, key, {
        value,
        configurable: true,
        writable: true,
        enumerable: true,
      });
    }
    return await run();
  } finally {
    for (const [key, descriptor] of previous) {
      if (descriptor === undefined) delete globalThis[key];
      else Object.defineProperty(globalThis, key, descriptor);
    }
  }
}

async function assertDefaultDevWalletPicker(page) {
  const picker = page.getByRole('radiogroup', { name: 'Wallet' });
  const wallets = picker.getByRole('radio');
  await expect(wallets).toHaveCount(1, { timeout: 15_000 });
  await expect(wallets.nth(0).locator('.row-tile-name')).toHaveText('Enbox Dev');
  await expect(wallets.nth(0)).toHaveAttribute('aria-checked', 'true');
  await expect(picker.getByRole('button', { name: /More/ })).toBeVisible();
}

export async function verifyNonLoopbackDefaults(appDir) {
  const browserSdk = await loadAppEsmModule(appDir, '@enbox/browser');
  assert.deepEqual(
    browserSdk.DEFAULT_WALLETS.map((wallet) => ({ name: wallet.name, url: wallet.url })),
    [{ name: 'Enbox Dev', url: DEV_WALLET_URL }],
    'DEFAULT_WALLETS must default to dev-wallet.enbox.id everywhere.',
  );
  assert.equal(browserSdk.DEV_WALLET?.url, DEV_WALLET_URL,
    `DEV_WALLET must point to ${DEV_WALLET_URL}.`);

  for (const origin of ['https://app.example.com/', 'capacitor://localhost/', 'http://localhost/']) {
    const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: origin });
    try {
      await withDomGlobals(dom, async () => {
        const handler = browserSdk.BrowserConnectHandler({
          appName: 'Smoke',
          preferredMethod: 'browser',
          rememberChoice: false,
        });
        const pending = handler.requestAccess({ permissionRequests: [] }).catch(() => undefined);
        try {
          const host = dom.window.document.getElementById('enbox-connect-modal');
          assert.ok(host?.shadowRoot, `Expected connect modal shadow root for ${origin}.`);
          const radios = [...host.shadowRoot.querySelectorAll('[role="radio"]')].map((el) => ({
            name: el.querySelector('.row-tile-name')?.textContent?.trim(),
            checked: el.getAttribute('aria-checked'),
          }));
          assert.deepEqual(radios, [{ name: 'Enbox Dev', checked: 'true' }],
            `Origin ${origin} must default to dev-wallet.enbox.id.`);
          assert.ok(host.shadowRoot.querySelector('.more-tile'),
            `Origin ${origin} must keep the "More" custom-wallet option available.`);
          assert.match(host.shadowRoot.querySelector('.wallet-description')?.textContent ?? '', /free dev DWN/i,
            `Origin ${origin} must display the dev-DWN warning description.`);
        } finally {
          dom.window.document.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape' }));
          await pending;
        }
      });
    } finally {
      dom.window.close();
    }
  }
  console.log('Non-loopback DEFAULT_WALLETS check passed.');
}

async function verifyProductionPreviewAndNonLoopbackDefaults(browser, appDir) {
  execFileSync('bun', ['run', 'build'], { cwd: appDir, stdio: 'inherit' });
  const previewUrl = `http://127.0.0.1:${PROD_PREVIEW_PORT}/`;
  let previewServer;
  let context;

  try {
    previewServer = await startServer(
      'bun', ['run', 'preview', '--', '--host', '127.0.0.1', '--port', String(PROD_PREVIEW_PORT), '--strictPort'],
      appDir, previewUrl,
    );
    context = await browser.newContext({ viewport: { width: 1280, height: 900 } });

    const page = await context.newPage();
    await page.goto(previewUrl);
    const connectButton = page.getByRole('button', { name: 'Connect wallet' });
    await expect(connectButton).toBeEnabled({ timeout: 20_000 });
    expect(await page.evaluate(() => navigator.serviceWorker.controller?.scriptURL)).toContain('/sw.js');

    await connectButton.click();
    await expect(page.getByText(/Scan with your phone['’]s camera/)).toBeVisible({ timeout: 20_000 });
    await expect(page.getByRole('button', { name: 'Open wallet window', exact: true })).toHaveCount(0);
    await assertDefaultDevWalletPicker(page);

    const qrLink = page.getByRole('link', { name: 'Open Enbox Dev on this device' });
    await expect(qrLink).toBeVisible({ timeout: 20_000 });
    await expect(qrLink).toHaveAttribute('href', /^https:\/\/dev-wallet\.enbox\.id\//);

    // Confirm the "More" disclosure lets users enter a custom wallet URL.
    await page.getByRole('radiogroup', { name: 'Wallet' }).getByRole('button', { name: /More/ }).click();
    await expect(page.getByPlaceholder('https://your-wallet.example')).toBeVisible();
    console.log('Production loopback preview smoke passed.');
  } catch (error) {
    if (context) await captureFailureScreenshots(context, 'preview');
    throw error;
  } finally {
    await context?.close();
    await previewServer?.stop();
  }

  await verifyNonLoopbackDefaults(appDir);
}

async function main() {
  const targetArg = process.argv[2];
  if (!targetArg) {
    console.error('Usage: node scripts/smoke-published-onboarding.mjs <scaffolded-app-dir>');
    process.exit(1);
  }
  const appDir = resolve(targetArg);
  assert.ok(existsSync(join(appDir, 'package.json')), `No package.json found in ${appDir}.`);

  const executablePath = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH;
  const browser = await chromium.launch({
    headless: true,
    ...(executablePath ? { executablePath } : {}),
  });
  try {
    await verifyDevServerOnboarding(browser, appDir);
    await verifyProductionPreviewAndNonLoopbackDefaults(browser, appDir);
  } finally {
    await browser.close();
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main();
}
