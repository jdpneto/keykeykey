/**
 * PIN unlock coverage. Covers:
 *
 *   1. Set a PIN from Settings, lock the vault, unlock with the PIN.
 *   2. Wrong-PIN attempt counter (SET_PIN handler seeds 5 attempts;
 *      UNLOCK_PIN decrements and surfaces `attemptsRemaining`).
 *   3. The PIN-wrapped DEK lives in chrome.storage.session only (finding H1),
 *      so clearing the session (what a browser restart does) disables PIN
 *      unlock until the user re-enters the PIN after a master unlock.
 *   4. New PINs need 6–8 digits.
 *   5. A wrong PIN can be retried on the pad (it clears after each submit).
 *   6. Upgrade path: a pre-H1 `pin_data` blob in chrome.storage.local is wiped
 *      when the service worker starts, and the user is asked to re-enter the
 *      PIN after the next master unlock.
 *
 * The background stores the PIN's digit count next to the wrapped DEK and the
 * PinPad submits on the last digit.
 */
import { test, expect } from '../fixtures/extension.js';
import type { BrowserContext, Page, Worker } from '@playwright/test';

const MASTER = 'test1234';
const PIN = '135790';
const WRONG_PIN = '000000';
const EXTENSION_START_TIMEOUT = 15_000;

async function createVault(popup: Page, password: string): Promise<void> {
  await popup.waitForFunction(() => (document.getElementById('root')?.children.length ?? 0) > 0, {
    timeout: 15_000,
  });
  await popup.getByPlaceholder(/at least 8 characters/i).fill(password);
  await popup.getByPlaceholder(/repeat your password/i).fill(password);
  await popup.getByRole('button', { name: /create vault/i }).click();
  await expect(popup.getByRole('heading', { name: /recovery key/i })).toBeVisible({
    timeout: 30_000,
  });
  await popup.getByRole('checkbox').check();
  await popup.getByRole('button', { name: /continue/i }).click();
  await expect(popup.getByText(/no items/i)).toBeVisible({ timeout: 5_000 });
}

async function serviceWorker(context: BrowserContext): Promise<Worker> {
  return context.serviceWorkers()[0] ?? (await context.waitForEvent('serviceworker'));
}

/**
 * Stop the extension's service worker through CDP, the way Chrome stops an
 * idle worker. Playwright keeps reporting the old Worker object afterwards,
 * so callers read state through an extension page instead.
 */
async function stopServiceWorker(context: BrowserContext, page: Page): Promise<void> {
  const cdp = await context.newCDPSession(page);
  let runningVersion: string | null = null;
  let stopped = false;
  cdp.on('ServiceWorker.workerVersionUpdated', ({ versions }) => {
    for (const v of versions) {
      if (v.runningStatus === 'running') runningVersion = v.versionId;
      if (v.runningStatus === 'stopped' && v.versionId === runningVersion) stopped = true;
    }
  });
  await cdp.send('ServiceWorker.enable');
  await expect.poll(() => runningVersion, { timeout: 5_000 }).not.toBeNull();
  await cdp.send('ServiceWorker.stopWorker', { versionId: runningVersion! });
  await expect.poll(() => stopped, { timeout: 5_000 }).toBe(true);
  await cdp.detach();
}

async function lockVault(popup: Page): Promise<void> {
  await popup.getByLabel('Lock vault').click();
  await expect(popup.getByRole('heading', { name: /unlock vault/i })).toBeVisible({
    timeout: 5_000,
  });
}

async function enterPin(popup: Page, pin: string): Promise<void> {
  // PinPad auto-submits once `pin.length >= maxLength`, so clicking the last
  // digit fires the UNLOCK_PIN message — no submit button to press.
  for (const ch of pin) {
    await popup.getByRole('button', { name: ch, exact: true }).click();
  }
}

/**
 * The Settings screen's PIN form uses plain `<input>` elements (not
 * placeholder-tagged), so target by the nearby "New PIN" / "Confirm PIN"
 * labels. Both inputs have `inputMode="numeric"`; text type-in works.
 */
async function setPinFromSettings(popup: Page, pin: string): Promise<void> {
  await popup.getByLabel('Settings').click();
  await expect(popup.getByText('Security')).toBeVisible({ timeout: 5_000 });
  await popup.getByRole('button', { name: /^set pin$/i }).click();
  await popup.getByPlaceholder(/^enter pin$/i).fill(pin);
  await popup.getByPlaceholder(/^confirm pin$/i).fill(pin);
  // Inside the form, the "Set PIN" button is the submit action.
  await popup.getByRole('button', { name: /^set pin$/i }).click();
  // Form collapses on success — the "Set PIN" / "Change PIN" button reappears.
  await expect(popup.getByRole('button', { name: /change pin/i })).toBeVisible({
    timeout: 5_000,
  });
}

/**
 * A single test covers both the happy-path PIN unlock and the wrong-PIN
 * attempt counter because the extension fixture is per-test: splitting the
 * flow across two `test(...)` blocks would get a fresh Chromium context for
 * the second, losing the PIN configuration from the first.
 */
test('@critical PIN unlock — set, unlock, and wrong-PIN counter', async ({ popup }) => {
  await createVault(popup, MASTER);
  await setPinFromSettings(popup, PIN);

  // Close Settings, lock, toggle to PIN entry, submit the correct PIN.
  await popup.getByLabel('Back').click();
  await popup.getByLabel('Lock vault').click();
  await expect(popup.getByRole('heading', { name: /unlock vault/i })).toBeVisible({
    timeout: 5_000,
  });
  await popup.getByRole('button', { name: /use pin instead/i }).click();
  await enterPin(popup, PIN);
  await expect(popup.getByText(/no items/i)).toBeVisible({ timeout: 10_000 });

  // Lock again and submit a wrong PIN. SET_PIN seeds `attemptsRemaining=5`,
  // so UNLOCK_PIN should surface "4 attempts remaining" on the first miss.
  await popup.getByLabel('Lock vault').click();
  await expect(popup.getByRole('heading', { name: /unlock vault/i })).toBeVisible({
    timeout: 5_000,
  });
  await popup.getByRole('button', { name: /use pin instead/i }).click();
  await enterPin(popup, WRONG_PIN);
  await expect(popup.getByText(/wrong pin\.\s*4 attempts remaining/i)).toBeVisible({
    timeout: 5_000,
  });

  // Recover with the master password — proves PIN-locked vaults fall back
  // to the password path and the remaining-attempts state persists.
  await popup.getByRole('button', { name: /use master password instead/i }).click();
  await popup.getByPlaceholder(/master password/i).fill(MASTER);
  await popup.getByRole('button', { name: /^unlock$/i }).click();
  await expect(popup.getByText(/no items/i)).toBeVisible({ timeout: 10_000 });
});

test('@critical PIN key stays in session storage and is re-entered after the session ends', async ({
  popup,
  context,
}) => {
  await createVault(popup, MASTER);
  await setPinFromSettings(popup, PIN);
  await popup.getByLabel('Back').click();

  // H1: nothing PIN-related that helps an offline attack may reach disk.
  const sw = await serviceWorker(context);
  const stored = await sw.evaluate(async () => {
    const local = await chrome.storage.local.get(null);
    const session = await chrome.storage.session.get('pin_session');
    return { local, session };
  });
  expect(stored.local).not.toHaveProperty('pin_data');
  expect(stored.local.pin_enabled).toBe(true);
  const pinSession = stored.session.pin_session as { wrappedDEK: string; pinLength: number };
  expect(pinSession.pinLength).toBe(PIN.length);
  expect(JSON.stringify(stored.local)).not.toContain(pinSession.wrappedDEK);

  // A browser restart wipes chrome.storage.session; simulate it, then lock.
  await sw.evaluate(() => chrome.storage.session.clear());
  await lockVault(popup);

  // PIN unlock is unavailable and the unlock screen says why.
  await expect(popup.getByRole('button', { name: /use pin instead/i })).toHaveCount(0);
  await expect(popup.getByText(/re-enter your pin/i)).toBeVisible();

  // Master unlock → one-time prompt to re-enter the PIN.
  await popup.getByPlaceholder(/master password/i).fill(MASTER);
  await popup.getByRole('button', { name: /^unlock$/i }).click();
  await expect(popup.getByRole('heading', { name: /re-enter your pin/i })).toBeVisible({
    timeout: 10_000,
  });
  await popup.getByPlaceholder(/^enter pin$/i).fill(PIN);
  await popup.getByPlaceholder(/^confirm pin$/i).fill(PIN);
  await popup.getByRole('button', { name: /turn on pin unlock/i }).click();
  await expect(popup.getByText(/no items/i)).toBeVisible({ timeout: 10_000 });

  // The re-armed PIN unlocks again.
  await lockVault(popup);
  await popup.getByRole('button', { name: /use pin instead/i }).click();
  await enterPin(popup, PIN);
  await expect(popup.getByText(/no items/i)).toBeVisible({ timeout: 10_000 });
});

test('"Not now" skips the PIN re-entry prompt for the rest of the session', async ({
  popup,
  context,
}) => {
  await createVault(popup, MASTER);
  await setPinFromSettings(popup, PIN);
  await popup.getByLabel('Back').click();

  const sw = await serviceWorker(context);
  await sw.evaluate(() => chrome.storage.session.clear());
  await lockVault(popup);

  await popup.getByPlaceholder(/master password/i).fill(MASTER);
  await popup.getByRole('button', { name: /^unlock$/i }).click();
  await expect(popup.getByRole('heading', { name: /re-enter your pin/i })).toBeVisible({
    timeout: 10_000,
  });
  await popup.getByRole('button', { name: /not now/i }).click();
  await expect(popup.getByText(/no items/i)).toBeVisible({ timeout: 5_000 });

  // Settings still offers to re-enter it.
  await popup.getByLabel('Settings').click();
  await expect(popup.getByRole('button', { name: /re-enter pin/i })).toBeVisible({
    timeout: 5_000,
  });
});

test('new PINs need at least 6 digits', async ({ popup }) => {
  await createVault(popup, MASTER);
  await popup.getByLabel('Settings').click();
  await expect(popup.getByText('Security')).toBeVisible({ timeout: 5_000 });
  await popup.getByRole('button', { name: /^set pin$/i }).click();
  await popup.getByPlaceholder(/^enter pin$/i).fill('4829');
  await popup.getByPlaceholder(/^confirm pin$/i).fill('4829');
  await popup.getByRole('button', { name: /^set pin$/i }).click();
  await expect(popup.getByText(/PIN must be 6–8 digits/)).toBeVisible({ timeout: 5_000 });
  await expect(popup.getByRole('button', { name: /change pin/i })).toHaveCount(0);
});

test('a wrong PIN can be retried on the pad without the master password', async ({
  popup,
  context,
}) => {
  await createVault(popup, MASTER);
  await setPinFromSettings(popup, PIN);
  await popup.getByLabel('Back').click();
  await lockVault(popup);

  await popup.getByRole('button', { name: /use pin instead/i }).click();
  await enterPin(popup, WRONG_PIN);
  await expect(popup.getByText(/wrong pin\.\s*4 attempts remaining/i)).toBeVisible({
    timeout: 10_000,
  });
  // The pad is enabled again once the wrong PIN has been checked.
  await expect(popup.getByRole('button', { name: '1', exact: true })).toBeEnabled();
  await enterPin(popup, PIN);
  await expect(popup.getByText(/no items/i)).toBeVisible({ timeout: 10_000 });

  // A correct PIN gives back the attempts.
  const sw = await serviceWorker(context);
  const attempts = await sw.evaluate(async () => {
    const { pin_session } = await chrome.storage.session.get('pin_session');
    return (pin_session as { attemptsRemaining: number }).attemptsRemaining;
  });
  expect(attempts).toBe(5);
});

test('@critical upgrade: a legacy on-disk PIN is wiped on service-worker start and re-entered', async ({
  popup,
  context,
  extensionId,
}) => {
  await createVault(popup, MASTER);

  // What a pre-H1 build left in chrome.storage.local.
  const oldSw = await serviceWorker(context);
  await oldSw.evaluate(() =>
    chrome.storage.local.set({
      pin_data: {
        pinHash: 'bGVnYWN5LXdyYXBwZWQtZGVr',
        salt: 'bGVnYWN5LXNhbHQ=',
        attemptsRemaining: 5,
      },
      pin_attempts: 5,
    }),
  );

  // Stop the service worker, as Chrome does when it goes idle or the
  // extension is updated. The next message starts a fresh one, whose init
  // runs the migration.
  await stopServiceWorker(context, popup);

  // Opening the popup wakes the new service worker (GET_STATUS).
  const page = await context.newPage();
  await page.goto(`chrome-extension://${extensionId}/src/popup/index.html`);
  await expect(page.getByRole('heading', { name: /unlock vault/i })).toBeVisible({
    timeout: EXTENSION_START_TIMEOUT,
  });
  // Extension pages share the service worker's chrome.storage.
  await expect
    .poll(
      () =>
        page.evaluate(() => chrome.storage.local.get(['pin_data', 'pin_attempts', 'pin_enabled'])),
      {
        timeout: EXTENSION_START_TIMEOUT,
      },
    )
    .toEqual({ pin_enabled: true });

  await expect(page.getByRole('button', { name: /use pin instead/i })).toHaveCount(0);
  await expect(page.getByText(/re-enter your pin/i)).toBeVisible();

  await page.getByPlaceholder(/master password/i).fill(MASTER);
  await page.getByRole('button', { name: /^unlock$/i }).click();
  await expect(page.getByRole('heading', { name: /re-enter your pin/i })).toBeVisible({
    timeout: 10_000,
  });
  await page.getByPlaceholder(/^enter pin$/i).fill(PIN);
  await page.getByPlaceholder(/^confirm pin$/i).fill(PIN);
  await page.getByRole('button', { name: /turn on pin unlock/i }).click();
  await expect(page.getByText(/no items/i)).toBeVisible({ timeout: 10_000 });

  const stored = await page.evaluate(() => chrome.storage.local.get(null));
  expect(stored).not.toHaveProperty('pin_data');
  expect(stored).not.toHaveProperty('pin_attempts');
  await page.close();
});
