/**
 * Tests for the background message handler.
 *
 * The handler orchestrates the vault store, storage persistence, auto-lock,
 * and responds to popup messages. We mock the browser APIs and use fast
 * Argon2 params by mocking the core crypto constants.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createBrowserMock } from '../lib/browser-mock.js';
import type { BackgroundMessage } from '../lib/messages.js';

// --- Browser mock ---
const browserMock = createBrowserMock();
vi.mock('webextension-polyfill', () => ({ default: browserMock }));

// --- Speed up Argon2id for tests ---
// Vault headers must carry real Argon2 params (deserializeVaultHeader rejects
// anything below the shipped preset), so instead of shrinking the preset the
// tests swap the KDF itself for a fast keyed hash. Different password/PIN or
// salt still yields a different key, so wrong-password / wrong-PIN paths are
// exercised for real.
// When set, every KDF run waits for it (lets a test observe state mid-unlock).
let kdfGate: Promise<void> | null = null;
const { setArgon2Adapter } = await import('@keykeykey/core/crypto');
setArgon2Adapter({
  async hash(password, salt, params) {
    if (kdfGate) await kdfGate;
    const input = new Uint8Array(salt.length + password.length);
    input.set(salt);
    input.set(password, salt.length);
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', input));
    return digest.slice(0, params.dkLen);
  },
});

const { createHandlerContext } = await import('./context.js');
const { routeMessage } = await import('./router.js');

type Sender = { tab?: { id?: number; url?: string } };

let ctx: ReturnType<typeof createHandlerContext>;

beforeEach(async () => {
  kdfGate = null;
  browserMock._reset();
  ctx = createHandlerContext();
  await ctx.init();
});

// Helper to send a message
async function send(msg: BackgroundMessage, sender?: Sender): Promise<Record<string, unknown>> {
  return (await routeMessage(msg, ctx, sender as never)) as Record<string, unknown>;
}

// ---------------------------------------------------------------------------
// GET_STATUS — needs_setup when no vault header
// ---------------------------------------------------------------------------

describe('GET_STATUS', () => {
  it('returns needs_setup when no vault header exists', async () => {
    const result = await send({ type: 'GET_STATUS' });
    expect(result).toEqual({
      status: 'needs_setup',
      hasPIN: false,
      pinLength: null,
      pinNeedsReentry: false,
      promptPinReentry: false,
      itemCount: 0,
    });
  });
});

// ---------------------------------------------------------------------------
// SETUP — creates vault, returns recovery key
// ---------------------------------------------------------------------------

describe('SETUP', () => {
  it('creates a vault and returns recovery key', async () => {
    const result = await send({ type: 'SETUP', password: 'TestPass123!' });

    expect(result).toHaveProperty('recoveryKey');
    expect(typeof result.recoveryKey).toBe('string');
    expect((result.recoveryKey as string).length).toBeGreaterThan(0);

    // After setup, status should be unlocked
    const status = await send({ type: 'GET_STATUS' });
    expect(status.status).toBe('unlocked');
  });
});

// ---------------------------------------------------------------------------
// LOCK → GET_STATUS returns locked
// ---------------------------------------------------------------------------

describe('LOCK', () => {
  it('locks the vault and status becomes locked', { timeout: 30_000 }, async () => {
    await send({ type: 'SETUP', password: 'TestPass123!' });

    const lockResult = await send({ type: 'LOCK' });
    expect(lockResult).toEqual({ ok: true });

    const status = await send({ type: 'GET_STATUS' });
    expect(status.status).toBe('locked');
  });
});

// ---------------------------------------------------------------------------
// UNLOCK
// ---------------------------------------------------------------------------

describe('UNLOCK', () => {
  it('unlocks with correct password', async () => {
    await send({ type: 'SETUP', password: 'TestPass123!' });
    await send({ type: 'LOCK' });

    const result = await send({ type: 'UNLOCK', password: 'TestPass123!' });
    expect(result).toEqual({ ok: true });

    const status = await send({ type: 'GET_STATUS' });
    expect(status.status).toBe('unlocked');
  });

  it('returns error with wrong password', async () => {
    await send({ type: 'SETUP', password: 'TestPass123!' });
    await send({ type: 'LOCK' });

    const result = await send({ type: 'UNLOCK', password: 'WrongPassword!' });
    expect(result).toHaveProperty('error');
    expect(typeof result.error).toBe('string');
  });

  it('returns friendly error when password is wrong (invalid tag)', async () => {
    await send({ type: 'SETUP', password: 'TestPass123!' });
    await send({ type: 'LOCK' });

    // Wrong password triggers "invalid tag" from @noble/ciphers Poly1305 verification
    const result = await send({ type: 'UNLOCK', password: 'WrongPassword!' });
    expect(result.error).toBe('Incorrect master password.');
  });
});

// ---------------------------------------------------------------------------
// ADD_ITEM + GET_ITEMS
// ---------------------------------------------------------------------------

describe('ADD_ITEM and GET_ITEMS', () => {
  it('adds an item and retrieves it', async () => {
    await send({ type: 'SETUP', password: 'TestPass123!' });

    const addResult = await send({
      type: 'ADD_ITEM',
      item: {
        type: 'credential',
        name: 'GitHub',
        username: 'user@example.com',
        password: 'secret123',
        url: 'https://github.com',
        notes: '',
        tags: [],
        favorite: false,
      },
    });
    expect(addResult).toHaveProperty('id');

    const getResult = await send({ type: 'GET_ITEMS' });
    const items = getResult.items as Array<Record<string, unknown>>;
    expect(items).toHaveLength(1);
    expect(items[0]!.name).toBe('GitHub');
  });
});

// ---------------------------------------------------------------------------
// SEARCH
// ---------------------------------------------------------------------------

describe('SEARCH', () => {
  it('finds matching items', async () => {
    await send({ type: 'SETUP', password: 'TestPass123!' });

    await send({
      type: 'ADD_ITEM',
      item: {
        type: 'credential',
        name: 'GitHub',
        username: 'user@example.com',
        password: 'secret123',
        url: 'https://github.com',
        notes: '',
        tags: [],
        favorite: false,
      },
    });

    await send({
      type: 'ADD_ITEM',
      item: {
        type: 'credential',
        name: 'GitLab',
        username: 'admin@example.com',
        password: 'secret456',
        url: 'https://gitlab.com',
        notes: '',
        tags: [],
        favorite: false,
      },
    });

    const result = await send({ type: 'SEARCH', query: 'GitHub' });
    const items = result.items as Array<Record<string, unknown>>;
    expect(items).toHaveLength(1);
    expect(items[0]!.name).toBe('GitHub');
  });
});

// ---------------------------------------------------------------------------
// DELETE_ITEM
// ---------------------------------------------------------------------------

describe('DELETE_ITEM', () => {
  it('removes an item', async () => {
    await send({ type: 'SETUP', password: 'TestPass123!' });

    const addResult = await send({
      type: 'ADD_ITEM',
      item: {
        type: 'credential',
        name: 'ToDelete',
        username: 'user',
        password: 'pass',
        url: 'https://example.com',
        notes: '',
        tags: [],
        favorite: false,
      },
    });

    const deleteResult = await send({ type: 'DELETE_ITEM', id: addResult.id as string });
    expect(deleteResult).toEqual({ ok: true });

    const getResult = await send({ type: 'GET_ITEMS' });
    const items = getResult.items as Array<Record<string, unknown>>;
    expect(items).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// PIN unlock (finding H1: the PIN-wrapped DEK lives in storage.session only)
// ---------------------------------------------------------------------------

const PIN = '482917';
const CONTENT_SCRIPT: Sender = { tab: { id: 7, url: 'https://evil.example/' } };

describe('SET_PIN', () => {
  it('requires the vault to be unlocked', async () => {
    const result = await send({ type: 'SET_PIN', pin: PIN });
    expect(result.error).toMatch(/unlocked/i);
  });

  it('rejects a new PIN shorter than 6 digits', async () => {
    await send({ type: 'SETUP', password: 'TestPassword123!' });
    const result = await send({ type: 'SET_PIN', pin: '4829' });
    expect(result.error).toMatch(/6.8 digits/);
    expect((await send({ type: 'GET_STATUS' })).hasPIN).toBe(false);
  });

  it('rejects a trivial PIN', async () => {
    await send({ type: 'SETUP', password: 'TestPassword123!' });
    const result = await send({ type: 'SET_PIN', pin: '123456' });
    expect(result.error).toMatch(/sequential/i);
  });

  it(
    'keeps the wrapped DEK in storage.session, never storage.local',
    { timeout: 30_000 },
    async () => {
      await send({ type: 'SETUP', password: 'TestPassword123!' });
      expect(await send({ type: 'SET_PIN', pin: PIN })).toEqual({ ok: true });

      const local = await browserMock.storage.local.get(null);
      expect(local).not.toHaveProperty('pin_data');
      expect(local.pin_enabled).toBe(true);

      const session = (await browserMock.storage.session.get('pin_session')).pin_session as Record<
        string,
        unknown
      >;
      expect(typeof session.wrappedDEK).toBe('string');
      expect(session.attemptsRemaining).toBe(5);
      expect(session.pinLength).toBe(6);
      for (const value of Object.values(local)) {
        expect(JSON.stringify(value)).not.toContain(session.wrappedDEK as string);
      }

      const status = await send({ type: 'GET_STATUS' });
      expect(status).toMatchObject({ hasPIN: true, pinLength: 6, pinNeedsReentry: false });
    },
  );

  it('is refused from content scripts', async () => {
    await send({ type: 'SETUP', password: 'TestPassword123!' });
    const result = await send({ type: 'SET_PIN', pin: PIN }, CONTENT_SCRIPT);
    expect(result.error).toMatch(/content scripts/i);
  });
});

describe('UNLOCK_PIN', () => {
  it('should unlock with correct PIN', { timeout: 30_000 }, async () => {
    // Setup vault
    await send({ type: 'SETUP', password: 'TestPassword123!' });

    // Set PIN
    await send({ type: 'SET_PIN', pin: PIN });

    // Lock
    await send({ type: 'LOCK' });

    // Unlock with PIN
    const result = await send({ type: 'UNLOCK_PIN', pin: PIN });
    expect(result.success).toBe(true);

    // Verify actually unlocked
    const status = await send({ type: 'GET_STATUS' });
    expect(status.status).toBe('unlocked');
  });

  it('decrements the in-memory counter on a wrong PIN', { timeout: 30_000 }, async () => {
    await send({ type: 'SETUP', password: 'TestPassword123!' });
    await send({ type: 'SET_PIN', pin: PIN });
    await send({ type: 'LOCK' });

    const result = await send({ type: 'UNLOCK_PIN', pin: '000000' });
    expect(result.error).toMatch(/wrong pin\. 4 attempts remaining/i);
    const session = (await browserMock.storage.session.get('pin_session')).pin_session as {
      attemptsRemaining: number;
    };
    expect(session.attemptsRemaining).toBe(4);
  });

  it(
    'locks the PIN out after the last attempt and asks for re-entry later',
    { timeout: 30_000 },
    async () => {
      await send({ type: 'SETUP', password: 'TestPassword123!' });
      await send({ type: 'SET_PIN', pin: PIN });
      await send({ type: 'LOCK' });
      const { pin_session } = await browserMock.storage.session.get('pin_session');
      await browserMock.storage.session.set({
        pin_session: { ...(pin_session as object), attemptsRemaining: 1 },
      });

      const result = await send({ type: 'UNLOCK_PIN', pin: '000000' });
      expect(result.error).toMatch(/locked out/i);
      expect(await browserMock.storage.session.get('pin_session')).toEqual({});

      const status = await send({ type: 'GET_STATUS' });
      expect(status).toMatchObject({ hasPIN: false, pinNeedsReentry: true });
    },
  );

  it('is refused from content scripts', { timeout: 30_000 }, async () => {
    await send({ type: 'SETUP', password: 'TestPassword123!' });
    await send({ type: 'SET_PIN', pin: PIN });
    await send({ type: 'LOCK' });
    const result = await send({ type: 'UNLOCK_PIN', pin: PIN }, CONTENT_SCRIPT);
    expect(result.error).toMatch(/content scripts/i);
    expect((await send({ type: 'GET_STATUS' })).status).toBe('locked');
  });

  it('a legacy 4-digit PIN armed in the session still unlocks', { timeout: 30_000 }, async () => {
    // Only reachable through the core legacy path, but UNLOCK_PIN must not
    // apply the new-PIN length rule to an existing PIN.
    const { deriveKEK, encrypt, ARGON2_PRESETS, SALT_SIZE } =
      await import('@keykeykey/core/crypto');
    const { toBase64 } = await import('@keykeykey/core/utils');
    await send({ type: 'SETUP', password: 'TestPassword123!' });
    const dek = ctx.store.getState().getDEK();
    const salt = crypto.getRandomValues(new Uint8Array(SALT_SIZE));
    const kek = await deriveKEK('4829', salt, ARGON2_PRESETS.pin);
    const { dekFingerprint } = await import('@keykeykey/core/pin');
    await browserMock.storage.session.set({
      pin_session: {
        wrappedDEK: toBase64(encrypt(dek, kek)),
        salt: toBase64(salt),
        attemptsRemaining: 5,
        pinLength: 4,
        vaultId: ctx.store.getState().header!.vaultId,
        dekFingerprint: dekFingerprint(dek),
      },
    });
    await send({ type: 'LOCK' });
    expect((await send({ type: 'UNLOCK_PIN', pin: '4829' })).success).toBe(true);
  });

  async function sessionAttempts(): Promise<number | undefined> {
    const { pin_session } = await browserMock.storage.session.get('pin_session');
    return (pin_session as { attemptsRemaining?: number } | undefined)?.attemptsRemaining;
  }

  it('a wrong PIN then the correct PIN unlocks and resets the counter', async () => {
    await send({ type: 'SETUP', password: 'TestPassword123!' });
    await send({ type: 'SET_PIN', pin: PIN });
    await send({ type: 'LOCK' });

    expect((await send({ type: 'UNLOCK_PIN', pin: '000000' })).error).toMatch(/4 attempts/);
    expect((await send({ type: 'UNLOCK_PIN', pin: PIN })).success).toBe(true);
    expect(await sessionAttempts()).toBe(5);
  });

  it('parallel wrong PINs each use up an attempt', async () => {
    await send({ type: 'SETUP', password: 'TestPassword123!' });
    await send({ type: 'SET_PIN', pin: PIN });
    await send({ type: 'LOCK' });

    const results = await Promise.all(
      Array.from({ length: 3 }, () => send({ type: 'UNLOCK_PIN', pin: '000000' })),
    );
    expect(results.map((r) => r.error).sort()).toEqual([
      'Wrong PIN. 2 attempts remaining.',
      'Wrong PIN. 3 attempts remaining.',
      'Wrong PIN. 4 attempts remaining.',
    ]);
    expect(await sessionAttempts()).toBe(2);
  });

  it('parallel wrong PINs past the limit lock the PIN out', async () => {
    await send({ type: 'SETUP', password: 'TestPassword123!' });
    await send({ type: 'SET_PIN', pin: PIN });
    await send({ type: 'LOCK' });

    const results = await Promise.all(
      Array.from({ length: 8 }, () => send({ type: 'UNLOCK_PIN', pin: '000000' })),
    );
    const errors = results.map((r) => String(r.error));
    expect(errors.filter((e) => /^Wrong PIN/.test(e))).toHaveLength(4);
    expect(errors.filter((e) => /locked out/i.test(e))).toHaveLength(1);
    expect(errors.filter((e) => /not available/i.test(e))).toHaveLength(3);
    expect(await browserMock.storage.session.get('pin_session')).toEqual({});
    // The correct PIN no longer works either.
    expect((await send({ type: 'UNLOCK_PIN', pin: PIN })).success).toBeUndefined();
  });

  it('counts the attempt before the slow KDF runs', async () => {
    await send({ type: 'SETUP', password: 'TestPassword123!' });
    await send({ type: 'SET_PIN', pin: PIN });
    await send({ type: 'LOCK' });

    let release!: () => void;
    kdfGate = new Promise((resolve) => (release = resolve));
    const pending = send({ type: 'UNLOCK_PIN', pin: PIN });
    for (let i = 0; i < 50 && (await sessionAttempts()) !== 4; i++) {
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    // A service worker killed mid-KDF still has the guess counted.
    expect(await sessionAttempts()).toBe(4);
    release();
    expect((await pending).success).toBe(true);
    expect(await sessionAttempts()).toBe(5);
  });

  it('an attempt left at 0 by an interrupted unlock is a lockout', async () => {
    await send({ type: 'SETUP', password: 'TestPassword123!' });
    await send({ type: 'SET_PIN', pin: PIN });
    await send({ type: 'LOCK' });
    const { pin_session } = await browserMock.storage.session.get('pin_session');
    await browserMock.storage.session.set({
      pin_session: { ...(pin_session as object), attemptsRemaining: 0 },
    });

    expect((await send({ type: 'UNLOCK_PIN', pin: PIN })).error).toMatch(/locked out/i);
    expect(await browserMock.storage.session.get('pin_session')).toEqual({});
  });
});

describe('PIN bound to the vault it wraps', () => {
  const PASSWORD = 'TestPassword123!';

  async function replaceHeaderWithAnotherVault(): Promise<void> {
    const { createVaultHeader, generateRecoveryKey, serializeVaultHeader, ARGON2_PRESETS } =
      await import('@keykeykey/core/crypto');
    const { toBase64 } = await import('@keykeykey/core/utils');
    const { header } = await createVaultHeader(
      'OtherPassword456!',
      generateRecoveryKey().raw,
      ARGON2_PRESETS.browser,
    );
    const b64 = toBase64(serializeVaultHeader(header));
    await browserMock.storage.local.set({ vault_header: b64 });
    ctx.headerBase64 = b64;
  }

  async function expectPinNeedsReentry(): Promise<void> {
    expect(await browserMock.storage.session.get('pin_session')).toEqual({});
    expect((await browserMock.storage.local.get('pin_enabled')).pin_enabled).toBe(true);
    expect(await send({ type: 'GET_STATUS' })).toMatchObject({
      hasPIN: false,
      pinNeedsReentry: true,
    });
  }

  it('SET_PIN records the vault and DEK the PIN wraps', async () => {
    const { dekFingerprint } = await import('@keykeykey/core/pin');
    await send({ type: 'SETUP', password: PASSWORD });
    await send({ type: 'SET_PIN', pin: PIN });
    const { pin_session } = await browserMock.storage.session.get('pin_session');
    expect(pin_session).toMatchObject({
      vaultId: ctx.store.getState().header!.vaultId,
      dekFingerprint: dekFingerprint(ctx.store.getState().getDEK()),
    });
  });

  it('refuses a PIN armed for a vault that sync has since replaced', async () => {
    await send({ type: 'SETUP', password: PASSWORD });
    await send({ type: 'SET_PIN', pin: PIN });
    await send({ type: 'LOCK' });
    await replaceHeaderWithAnotherVault();

    const result = await send({ type: 'UNLOCK_PIN', pin: PIN });
    expect(result.error).toBe('PIN is out of date. Use your master password.');
    expect((await send({ type: 'GET_STATUS' })).status).toBe('locked');
    await expectPinNeedsReentry();
  });

  it('refuses a PIN whose DEK does not match the recorded fingerprint', async () => {
    await send({ type: 'SETUP', password: PASSWORD });
    await send({ type: 'SET_PIN', pin: PIN });
    await send({ type: 'LOCK' });
    const { pin_session } = await browserMock.storage.session.get('pin_session');
    await browserMock.storage.session.set({
      pin_session: { ...(pin_session as object), dekFingerprint: 'AAAAAAAAAAA=' },
    });

    const result = await send({ type: 'UNLOCK_PIN', pin: PIN });
    expect(result.error).toMatch(/out of date/i);
    expect((await send({ type: 'GET_STATUS' })).status).toBe('locked');
    await expectPinNeedsReentry();
  });

  it('a master-password unlock drops a PIN that wraps another DEK', async () => {
    await send({ type: 'SETUP', password: PASSWORD });
    await send({ type: 'SET_PIN', pin: PIN });
    await send({ type: 'LOCK' });
    const { pin_session } = await browserMock.storage.session.get('pin_session');
    await browserMock.storage.session.set({
      pin_session: { ...(pin_session as object), dekFingerprint: 'AAAAAAAAAAA=' },
    });

    expect(await send({ type: 'UNLOCK', password: PASSWORD })).toEqual({ ok: true });
    await expectPinNeedsReentry();
  });

  it('a master-password unlock keeps a PIN that matches the vault', async () => {
    await send({ type: 'SETUP', password: PASSWORD });
    await send({ type: 'SET_PIN', pin: PIN });
    await send({ type: 'LOCK' });
    await send({ type: 'UNLOCK', password: PASSWORD });
    expect((await send({ type: 'GET_STATUS' })).hasPIN).toBe(true);
  });

  it('REPLACE_LOCAL clears the session PIN once the cloud vault is in place', async () => {
    await send({ type: 'SETUP', password: PASSWORD });
    await send({ type: 'SET_PIN', pin: PIN });
    ctx.getLifecycle = (() => ({
      replaceLocal: async () => ({ success: true }),
    })) as unknown as typeof ctx.getLifecycle;

    expect((await send({ type: 'REPLACE_LOCAL' })).success).toBe(true);
    await expectPinNeedsReentry();
  });

  it('a failed REPLACE_LOCAL keeps the session PIN', async () => {
    await send({ type: 'SETUP', password: PASSWORD });
    await send({ type: 'SET_PIN', pin: PIN });
    ctx.getLifecycle = (() => ({
      replaceLocal: async () => ({ success: false, error: 'offline' }),
    })) as unknown as typeof ctx.getLifecycle;

    await send({ type: 'REPLACE_LOCAL' });
    expect((await send({ type: 'GET_STATUS' })).hasPIN).toBe(true);
  });

  it('RESTORE_FROM_CLOUD clears any session PIN', async () => {
    await browserMock.storage.session.set({
      pin_session: {
        wrappedDEK: 'AA==',
        salt: 'AA==',
        attemptsRemaining: 5,
        pinLength: 6,
        vaultId: 'old',
        dekFingerprint: 'AAAAAAAAAAA=',
      },
    });
    ctx.initLifecycle = (() => ({
      restoreFromCloud: async () => ({ success: true }),
    })) as unknown as typeof ctx.initLifecycle;

    const result = await send({
      type: 'RESTORE_FROM_CLOUD',
      config: { provider: 'webdav' } as never,
      masterPassword: PASSWORD,
    });
    expect(result.success).toBe(true);
    expect(await browserMock.storage.session.get('pin_session')).toEqual({});
  });
});

describe('PIN after a browser restart', () => {
  async function setUpPinAndRestart(): Promise<void> {
    await send({ type: 'SETUP', password: 'TestPassword123!' });
    await send({ type: 'SET_PIN', pin: PIN });
    browserMock._restartBrowser();
    ctx = createHandlerContext();
    await ctx.init();
  }

  it(
    'PIN unlock is unavailable and the user is told to use the master password',
    { timeout: 30_000 },
    async () => {
      await setUpPinAndRestart();
      const status = await send({ type: 'GET_STATUS' });
      expect(status).toMatchObject({
        status: 'locked',
        hasPIN: false,
        pinLength: null,
        pinNeedsReentry: true,
        promptPinReentry: true,
      });
      const result = await send({ type: 'UNLOCK_PIN', pin: PIN });
      expect(result.error).toMatch(/master password/i);
    },
  );

  it('re-entering the PIN after a master unlock re-arms it', { timeout: 30_000 }, async () => {
    await setUpPinAndRestart();
    await send({ type: 'UNLOCK', password: 'TestPassword123!' });
    expect(await send({ type: 'SET_PIN', pin: PIN })).toEqual({ ok: true });
    expect(await send({ type: 'GET_STATUS' })).toMatchObject({
      hasPIN: true,
      pinNeedsReentry: false,
      promptPinReentry: false,
    });
    await send({ type: 'LOCK' });
    expect((await send({ type: 'UNLOCK_PIN', pin: PIN })).success).toBe(true);
  });

  it('"Not now" hides the prompt for this browser session only', { timeout: 30_000 }, async () => {
    await setUpPinAndRestart();
    await send({ type: 'UNLOCK', password: 'TestPassword123!' });
    expect(await send({ type: 'DISMISS_PIN_REENTRY' })).toEqual({ ok: true });
    expect(await send({ type: 'GET_STATUS' })).toMatchObject({
      pinNeedsReentry: true,
      promptPinReentry: false,
    });
    browserMock._restartBrowser();
    expect(await send({ type: 'GET_STATUS' })).toMatchObject({ promptPinReentry: true });
  });

  it('REMOVE_PIN turns PIN unlock off entirely', { timeout: 30_000 }, async () => {
    await setUpPinAndRestart();
    await send({ type: 'UNLOCK', password: 'TestPassword123!' });
    expect(await send({ type: 'REMOVE_PIN' })).toEqual({ ok: true });
    expect(await send({ type: 'GET_STATUS' })).toMatchObject({
      hasPIN: false,
      pinNeedsReentry: false,
      promptPinReentry: false,
    });
    expect(await browserMock.storage.local.get('pin_enabled')).toEqual({});
  });
});

describe('startup', () => {
  it('migrates a legacy on-disk PIN: wipes it and asks for re-entry', async () => {
    await send({ type: 'SETUP', password: 'TestPassword123!' });
    await browserMock.storage.local.set({
      pin_data: { pinHash: 'legacywrapped==', salt: 'legacysalt==', attemptsRemaining: 5 },
    });
    ctx = createHandlerContext();
    await ctx.init();

    const local = await browserMock.storage.local.get(null);
    expect(local).not.toHaveProperty('pin_data');
    expect(local.pin_enabled).toBe(true);
    expect(await send({ type: 'GET_STATUS' })).toMatchObject({
      status: 'locked',
      hasPIN: false,
      pinNeedsReentry: true,
    });
  });

  it('restricts storage.session to trusted extension contexts', async () => {
    expect(browserMock._sessionAccessLevelCalls).toEqual([{ accessLevel: 'TRUSTED_CONTEXTS' }]);
  });
});

describe('RESET_VAULT (PIN)', () => {
  it('clears the PIN and the pinEnabled preference', { timeout: 30_000 }, async () => {
    await send({ type: 'SETUP', password: 'TestPassword123!' });
    await send({ type: 'SET_PIN', pin: PIN });
    await send({ type: 'RESET_VAULT' });
    expect(await browserMock.storage.session.get('pin_session')).toEqual({});
    expect(await browserMock.storage.local.get('pin_enabled')).toEqual({});
  });
});

// ---------------------------------------------------------------------------
// GENERATE_PASSWORD
// ---------------------------------------------------------------------------

describe('GENERATE_PASSWORD', () => {
  it('returns a password and entropy', async () => {
    const result = await send({
      type: 'GENERATE_PASSWORD',
      options: { mode: 'random', length: 16 },
    });
    expect(typeof result.password).toBe('string');
    expect((result.password as string).length).toBe(16);
    expect(typeof result.entropy).toBe('number');
    expect(result.entropy as number).toBeGreaterThan(0);
  });
});

// ---------------------------------------------------------------------------
// GET_ACTIVE_TAB_URL
// ---------------------------------------------------------------------------

describe('GET_ACTIVE_TAB_URL', () => {
  it('returns the active tab URL', async () => {
    const result = await send({ type: 'GET_ACTIVE_TAB_URL' });
    expect(result.url).toBe('https://github.com/user/repo');
  });
});

// ---------------------------------------------------------------------------
// CAPTURE_VISIBLE_TAB
// ---------------------------------------------------------------------------

describe('CAPTURE_VISIBLE_TAB', () => {
  it('returns the screenshot data URL captured by browser.tabs', async () => {
    const result = await send({ type: 'CAPTURE_VISIBLE_TAB' });
    expect(result.dataUrl).toBe('data:image/png;base64,FAKE');
  });
});

// ---------------------------------------------------------------------------
// GET_SETTINGS and UPDATE_SETTINGS
// ---------------------------------------------------------------------------

describe('Settings', () => {
  it('returns default settings', async () => {
    const result = await send({ type: 'GET_SETTINGS' });
    expect(result.settings).toEqual({
      autoLockMode: 'timed',
      autoLockMinutes: 60,
      themeMode: 'system',
    });
  });

  it('persists updated settings', async () => {
    const updateResult = await send({
      type: 'UPDATE_SETTINGS',
      settings: { autoLockMinutes: 5 },
    });
    expect(updateResult).toEqual({ ok: true });

    const result = await send({ type: 'GET_SETTINGS' });
    expect((result.settings as Record<string, unknown>).autoLockMinutes).toBe(5);
  });
});

// ---------------------------------------------------------------------------
// Helper: set up vault with a test credential, returns the credential id
// ---------------------------------------------------------------------------

async function setupVaultWithCredential(): Promise<string> {
  await send({ type: 'SETUP', password: 'TestPass123!' });
  const addResult = await send({
    type: 'ADD_ITEM',
    item: {
      type: 'credential',
      name: 'GitHub',
      username: 'user@example.com',
      password: 'secret123',
      url: 'https://github.com',
      notes: '',
      tags: [],
      favorite: false,
    },
  });
  return addResult.id as string;
}

// ---------------------------------------------------------------------------
// GET_CREDENTIALS_FOR_TAB
// ---------------------------------------------------------------------------

describe('GET_CREDENTIALS_FOR_TAB', () => {
  it('returns count of matching credentials for hostname', async () => {
    await setupVaultWithCredential();
    const result = await send({ type: 'GET_CREDENTIALS_FOR_TAB', hostname: 'github.com' });
    expect(result.count).toBe(1);
  });

  it('returns 0 for unmatched hostname', async () => {
    await setupVaultWithCredential();
    const result = await send({ type: 'GET_CREDENTIALS_FOR_TAB', hostname: 'unknown.com' });
    expect(result.count).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// GET_MATCHING_CREDENTIALS
// ---------------------------------------------------------------------------

describe('GET_MATCHING_CREDENTIALS', () => {
  it('returns credentials without passwords', async () => {
    await setupVaultWithCredential();
    const result = await send(
      { type: 'GET_MATCHING_CREDENTIALS', hostname: 'github.com' },
      { tab: { id: 100, url: 'https://github.com/login' } },
    );
    const creds = result.credentials as { id: string; name: string; username: string }[];
    expect(creds).toHaveLength(1);
    expect(creds[0]).toHaveProperty('id');
    expect(creds[0]).toHaveProperty('name', 'GitHub');
    expect(creds[0]).toHaveProperty('username', 'user@example.com');
    expect(creds[0]).not.toHaveProperty('password');
  });

  it('populates tab allowlist', async () => {
    const credId = await setupVaultWithCredential();
    ctx.tabAllowlists.clear();
    await send(
      { type: 'GET_MATCHING_CREDENTIALS', hostname: 'github.com' },
      { tab: { id: 200, url: 'https://github.com/login' } },
    );
    expect(ctx.tabAllowlists.has(200)).toBe(true);
    expect(ctx.tabAllowlists.get(200)!.has(credId)).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// FILL_CREDENTIAL
// ---------------------------------------------------------------------------

describe('FILL_CREDENTIAL', () => {
  it('returns username and password for valid ID in allowlist', async () => {
    const credId = await setupVaultWithCredential();
    // Populate allowlist
    await send(
      { type: 'GET_MATCHING_CREDENTIALS', hostname: 'github.com' },
      { tab: { id: 300, url: 'https://github.com/login' } },
    );
    const result = await send(
      { type: 'FILL_CREDENTIAL', id: credId },
      { tab: { id: 300, url: 'https://github.com/login' } },
    );
    expect(result.username).toBe('user@example.com');
    expect(result.password).toBe('secret123');
  });

  it('rejects when vault is locked', async () => {
    const credId = await setupVaultWithCredential();
    await send({ type: 'LOCK' });
    const result = await send(
      { type: 'FILL_CREDENTIAL', id: credId },
      { tab: { id: 300, url: 'https://github.com/login' } },
    );
    expect(result.error).toBe('Vault is locked');
  });

  it('rejects when ID not in allowlist', async () => {
    await setupVaultWithCredential();
    ctx.tabAllowlists.clear();
    const result = await send(
      { type: 'FILL_CREDENTIAL', id: 'nonexistent-id' },
      { tab: { id: 300, url: 'https://github.com/login' } },
    );
    expect(result).toHaveProperty('error');
  });

  it('rejects when sender domain does not match credential domain', async () => {
    const credId = await setupVaultWithCredential();
    // Manually populate allowlist to bypass GET_MATCHING_CREDENTIALS domain filter
    ctx.tabAllowlists.set(400, new Set([credId]));
    const result = await send(
      { type: 'FILL_CREDENTIAL', id: credId },
      { tab: { id: 400, url: 'https://evil.com/phish' } },
    );
    expect(result.error).toBe('Domain mismatch');
  });
});

// ---------------------------------------------------------------------------
// GET_MATCHING_TOTP_CREDENTIALS
// ---------------------------------------------------------------------------

describe('GET_MATCHING_TOTP_CREDENTIALS', () => {
  it('returns only credentials with a totp field', async () => {
    const totpId = await setupVaultWithTotpCredential();
    // Also add a non-TOTP credential on the same domain.
    await send({
      type: 'ADD_ITEM',
      item: {
        type: 'credential',
        name: 'GitHub (no 2FA)',
        username: 'other@example.com',
        password: 'p',
        url: 'https://github.com',
        notes: '',
        tags: [],
        favorite: false,
      },
    });
    const result = await send(
      { type: 'GET_MATCHING_TOTP_CREDENTIALS', hostname: 'github.com' },
      { tab: { id: 500, url: 'https://github.com/login' } },
    );
    const creds = result.credentials as { id: string; name: string; username: string }[];
    expect(creds).toHaveLength(1);
    expect(creds[0]!.id).toBe(totpId);
    expect(creds[0]!).not.toHaveProperty('totp');
    expect(creds[0]!).not.toHaveProperty('password');
  });

  it('populates the tab allowlist for subsequent FILL_TOTP_CODE', async () => {
    const totpId = await setupVaultWithTotpCredential();
    ctx.tabAllowlists.clear();
    await send(
      { type: 'GET_MATCHING_TOTP_CREDENTIALS', hostname: 'github.com' },
      { tab: { id: 600, url: 'https://github.com/login' } },
    );
    expect(ctx.tabAllowlists.get(600)?.has(totpId)).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// FILL_TOTP_CODE
// ---------------------------------------------------------------------------

describe('FILL_TOTP_CODE', () => {
  it('returns a current 6-digit code for a credential in the allowlist', async () => {
    const totpId = await setupVaultWithTotpCredential();
    await send(
      { type: 'GET_MATCHING_TOTP_CREDENTIALS', hostname: 'github.com' },
      { tab: { id: 700, url: 'https://github.com/login' } },
    );
    const result = await send(
      { type: 'FILL_TOTP_CODE', id: totpId },
      { tab: { id: 700, url: 'https://github.com/login' } },
    );
    expect(result.code).toMatch(/^\d{6}$/);
    expect(result).not.toHaveProperty('totp');
    expect(result).not.toHaveProperty('password');
  });

  it('rejects when the vault is locked', async () => {
    const totpId = await setupVaultWithTotpCredential();
    await send({ type: 'LOCK' });
    const result = await send(
      { type: 'FILL_TOTP_CODE', id: totpId },
      { tab: { id: 700, url: 'https://github.com/login' } },
    );
    expect(result.error).toBe('Vault is locked');
  });

  it('rejects when the credential is not in the tab allowlist', async () => {
    const totpId = await setupVaultWithTotpCredential();
    ctx.tabAllowlists.clear();
    const result = await send(
      { type: 'FILL_TOTP_CODE', id: totpId },
      { tab: { id: 700, url: 'https://github.com/login' } },
    );
    expect(result.error).toMatch(/allowlist/i);
  });

  it('rejects when the sender domain does not match the credential domain', async () => {
    const totpId = await setupVaultWithTotpCredential();
    ctx.tabAllowlists.set(800, new Set([totpId]));
    const result = await send(
      { type: 'FILL_TOTP_CODE', id: totpId },
      { tab: { id: 800, url: 'https://evil.com/phish' } },
    );
    expect(result.error).toBe('Domain mismatch');
  });

  it('rejects when the credential has no totp secret', async () => {
    const credId = await setupVaultWithCredential();
    ctx.tabAllowlists.set(900, new Set([credId]));
    const result = await send(
      { type: 'FILL_TOTP_CODE', id: credId },
      { tab: { id: 900, url: 'https://github.com/login' } },
    );
    expect(result.error).toMatch(/no totp/i);
  });
});

async function setupVaultWithTotpCredential(): Promise<string> {
  await send({ type: 'SETUP', password: 'TestPass123!' });
  const addResult = await send({
    type: 'ADD_ITEM',
    item: {
      type: 'credential',
      name: 'GitHub',
      username: 'user@example.com',
      password: 'secret123',
      url: 'https://github.com',
      totp: 'otpauth://totp/GitHub:user@example.com?secret=JBSWY3DPEHPK3PXP&issuer=GitHub',
      notes: '',
      tags: [],
      favorite: false,
    },
  });
  return addResult.id as string;
}

// ---------------------------------------------------------------------------
// CHECK_CREDENTIAL_EXISTS
// ---------------------------------------------------------------------------

describe('CHECK_CREDENTIAL_EXISTS', () => {
  it('returns exists:false for new credential', async () => {
    await setupVaultWithCredential();
    const result = await send({
      type: 'CHECK_CREDENTIAL_EXISTS',
      hostname: 'github.com',
      username: 'newuser@example.com',
      password: 'newpass',
    });
    expect(result.exists).toBe(false);
    expect(result.changed).toBe(false);
  });

  it('returns exists:true,changed:false for unchanged credential', async () => {
    await setupVaultWithCredential();
    const result = await send({
      type: 'CHECK_CREDENTIAL_EXISTS',
      hostname: 'github.com',
      username: 'user@example.com',
      password: 'secret123',
    });
    expect(result.exists).toBe(true);
    expect(result.changed).toBe(false);
  });

  it('returns exists:true,changed:true for changed password', async () => {
    await setupVaultWithCredential();
    const result = await send({
      type: 'CHECK_CREDENTIAL_EXISTS',
      hostname: 'github.com',
      username: 'user@example.com',
      password: 'newpassword',
    });
    expect(result.exists).toBe(true);
    expect(result.changed).toBe(true);
    expect(result.credentialId).toBeDefined();
  });
});

// ---------------------------------------------------------------------------
// SAVE_CREDENTIAL
// ---------------------------------------------------------------------------

describe('SAVE_CREDENTIAL', () => {
  it('adds credential to vault', async () => {
    await setupVaultWithCredential();
    const result = await send(
      {
        type: 'SAVE_CREDENTIAL',
        url: 'https://gitlab.com',
        username: 'admin@gitlab.com',
        password: 'gitlabpass',
        name: 'gitlab.com',
      },
      { tab: { id: 500, url: 'https://gitlab.com/login' } },
    );
    expect(result.success).toBe(true);

    const items = await send({ type: 'GET_ITEMS' });
    const allItems = items.items as Array<Record<string, unknown>>;
    expect(allItems).toHaveLength(2);
  });
});

// ---------------------------------------------------------------------------
// UPDATE_CREDENTIAL
// ---------------------------------------------------------------------------

describe('UPDATE_CREDENTIAL', () => {
  it('updates credential password', async () => {
    const credId = await setupVaultWithCredential();
    const result = await send(
      {
        type: 'UPDATE_CREDENTIAL',
        credentialId: credId,
        password: 'updatedPassword!',
      },
      { tab: { id: 600, url: 'https://github.com/settings' } },
    );
    expect(result.success).toBe(true);

    const items = await send({ type: 'GET_ITEMS' });
    const allItems = items.items as Array<Record<string, unknown>>;
    const updated = allItems.find((i) => i.id === credId);
    expect(updated).toBeDefined();
    expect(updated!.password).toBe('updatedPassword!');
  });
});

// ---------------------------------------------------------------------------
// RESET_VAULT
// ---------------------------------------------------------------------------

describe('RESET_VAULT', () => {
  it('should reset vault and clear all storage', async () => {
    // First setup a vault
    await send({ type: 'SETUP', password: 'TestPassword123!' });
    // Then reset
    const result = await send({ type: 'RESET_VAULT' });
    expect(result).toEqual({ ok: true });
    // Verify status is now needs_setup
    const status = await send({ type: 'GET_STATUS' });
    expect(status.status).toBe('needs_setup');
  });

  it('should reject RESET_VAULT from content scripts', async () => {
    await send({ type: 'SETUP', password: 'TestPassword123!' });
    // Content scripts have sender.tab set
    const result = await send({ type: 'RESET_VAULT' }, {
      tab: { id: 1, url: 'https://evil.com' },
    } as Sender);
    expect(result).toHaveProperty('error');
    // Vault should still exist
    const status = await send({ type: 'GET_STATUS' });
    expect(status.status).not.toBe('needs_setup');
  });
});

// ---------------------------------------------------------------------------
// GET_ITEMS_FOR_HOST
// ---------------------------------------------------------------------------

describe('GET_ITEMS_FOR_HOST', () => {
  it('returns all items and matched IDs for a given hostname', async () => {
    await send({ type: 'SETUP', password: 'TestPass123!' });

    await send({
      type: 'ADD_ITEM',
      item: {
        type: 'credential',
        name: 'GitHub',
        username: 'user',
        password: 'pass',
        url: 'https://github.com',
        notes: '',
        tags: [],
        favorite: false,
      },
    });
    await send({
      type: 'ADD_ITEM',
      item: {
        type: 'credential',
        name: 'GitLab',
        username: 'user2',
        password: 'pass2',
        url: 'https://gitlab.com',
        notes: '',
        tags: [],
        favorite: false,
      },
    });

    const result = await send({ type: 'GET_ITEMS_FOR_HOST', hostname: 'github.com' });
    expect(result.items).toHaveLength(2);
    expect(result.matchedIds).toHaveLength(1);
    const githubItem = (result.items as Array<{ id: string; name: string }>).find(
      (i) => i.name === 'GitHub',
    );
    expect(result.matchedIds).toContain(githubItem!.id);
  });

  it('returns empty matchedIds when no credentials match hostname', async () => {
    await send({ type: 'SETUP', password: 'TestPass123!' });
    await send({
      type: 'ADD_ITEM',
      item: {
        type: 'credential',
        name: 'GitHub',
        username: 'user',
        password: 'pass',
        url: 'https://github.com',
        notes: '',
        tags: [],
        favorite: false,
      },
    });

    const result = await send({ type: 'GET_ITEMS_FOR_HOST', hostname: 'example.com' });
    expect(result.items).toHaveLength(1);
    expect(result.matchedIds).toHaveLength(0);
  });

  it('returns error when vault is locked', async () => {
    const result = await send({ type: 'GET_ITEMS_FOR_HOST', hostname: 'github.com' });
    expect(result.error).toBe('Vault is locked');
  });
});

// ---------------------------------------------------------------------------
// Items handlers reject content-script callers
//
// All six items handlers (GET_ITEMS, GET_ITEMS_FOR_HOST, SEARCH, ADD_ITEM,
// UPDATE_ITEM, DELETE_ITEM) expose the entire decrypted vault or the
// generic CRUD surface and must be popup-only. Content scripts get the
// dedicated, narrowly-scoped autofill handlers in `credentials.ts`.
// ---------------------------------------------------------------------------

describe('Items handlers reject content-script callers', () => {
  const evilSender: Sender = { tab: { id: 1, url: 'https://evil.com' } };

  // Read-handler rejection tests skip SETUP intentionally: the sender
  // guard fires BEFORE the unlocked-vault check, so the rejection is
  // identical regardless of vault state. (Saves an Argon2 round per
  // test.)

  it('GET_ITEMS rejects when called from a web-page tab', async () => {
    const result = await send({ type: 'GET_ITEMS' }, evilSender);
    expect(result.error).toBe('Not allowed from content scripts');
    expect(result).not.toHaveProperty('items');
  });

  it('GET_ITEMS_FOR_HOST rejects when called from a web-page tab', async () => {
    const result = await send({ type: 'GET_ITEMS_FOR_HOST', hostname: 'github.com' }, evilSender);
    expect(result.error).toBe('Not allowed from content scripts');
    expect(result).not.toHaveProperty('items');
  });

  it('SEARCH rejects when called from a web-page tab', async () => {
    const result = await send({ type: 'SEARCH', query: 'github' }, evilSender);
    expect(result.error).toBe('Not allowed from content scripts');
    expect(result).not.toHaveProperty('items');
  });

  it('ADD_ITEM rejects when called from a web-page tab', async () => {
    await send({ type: 'SETUP', password: 'TestPass123!' });
    const result = await send(
      {
        type: 'ADD_ITEM',
        item: {
          type: 'credential',
          name: 'Forged',
          username: 'attacker',
          password: 'attacker-pwd',
          url: 'https://evil.com',
          notes: '',
          tags: [],
          favorite: false,
        },
      },
      evilSender,
    );
    expect(result.error).toBe('Not allowed from content scripts');
    // Verify nothing was added to the vault.
    const list = await send({ type: 'GET_ITEMS' });
    expect((list.items as unknown[]).length).toBe(0);
  });

  it('UPDATE_ITEM rejects when called from a web-page tab', async () => {
    await send({ type: 'SETUP', password: 'TestPass123!' });
    const addRes = await send({
      type: 'ADD_ITEM',
      item: {
        type: 'credential',
        name: 'GitHub',
        username: 'me',
        password: 'original',
        url: 'https://github.com',
        notes: '',
        tags: [],
        favorite: false,
      },
    });
    const id = addRes.id as string;
    const result = await send(
      { type: 'UPDATE_ITEM', id, updates: { password: 'overwritten-by-attacker' } },
      evilSender,
    );
    expect(result.error).toBe('Not allowed from content scripts');
    // Verify the password was NOT overwritten.
    const list = await send({ type: 'GET_ITEMS' });
    const item = (list.items as { id: string; password: string }[]).find((i) => i.id === id);
    expect(item?.password).toBe('original');
  });

  it('DELETE_ITEM rejects when called from a web-page tab', async () => {
    await send({ type: 'SETUP', password: 'TestPass123!' });
    const addRes = await send({
      type: 'ADD_ITEM',
      item: {
        type: 'credential',
        name: 'GitHub',
        username: 'me',
        password: 'p',
        url: 'https://github.com',
        notes: '',
        tags: [],
        favorite: false,
      },
    });
    const id = addRes.id as string;
    const result = await send({ type: 'DELETE_ITEM', id }, evilSender);
    expect(result.error).toBe('Not allowed from content scripts');
    // Verify the item still exists.
    const list = await send({ type: 'GET_ITEMS' });
    expect((list.items as { id: string }[]).some((i) => i.id === id)).toBe(true);
  });
});
