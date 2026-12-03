/**
 * Tests for browser.storage.local persistence layer.
 *
 * The storage module imports `browser` from 'webextension-polyfill'.
 * We mock the module with vi.mock() so the polyfill (which requires a real
 * browser environment) is never executed during tests.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createBrowserMock } from '../lib/browser-mock.js';
import { DEFAULT_SETTINGS } from '../lib/messages.js';

const browserMock = createBrowserMock();

vi.mock('webextension-polyfill', () => ({ default: browserMock }));

const {
  loadVaultHeader,
  saveVaultHeader,
  loadEncryptedItems,
  saveEncryptedItem,
  deleteEncryptedItem,
  loadSettings,
  saveSettings,
  loadPinData,
  savePinData,
  updatePinAttempts,
  clearPinData,
  withPinLock,
  isPinEnabled,
  setPinEnabled,
  isPinReentryDismissed,
  dismissPinReentry,
  clearPinReentryDismissed,
  restrictSessionStorageToTrustedContexts,
  migrateLegacyPinStorage,
  loadSyncConfig,
  saveSyncConfig,
  clearSyncConfig,
  saveSyncConfigEncrypted,
  loadSyncConfigEncrypted,
  clearSyncConfigEncrypted,
  migrateSyncConfig,
} = await import('./storage.js');

beforeEach(() => {
  browserMock._reset();
});

// ---------------------------------------------------------------------------
// Vault header
// ---------------------------------------------------------------------------

describe('loadVaultHeader / saveVaultHeader', () => {
  it('returns null when storage is empty', async () => {
    const result = await loadVaultHeader();
    expect(result).toBeNull();
  });

  it('round-trips a vault header string', async () => {
    const header = 'base64encodedvaultheader==';
    await saveVaultHeader(header);
    const loaded = await loadVaultHeader();
    expect(loaded).toBe(header);
  });

  it('overwrites a previous vault header', async () => {
    await saveVaultHeader('first-header');
    await saveVaultHeader('second-header');
    const loaded = await loadVaultHeader();
    expect(loaded).toBe('second-header');
  });
});

// ---------------------------------------------------------------------------
// Encrypted items
// ---------------------------------------------------------------------------

describe('loadEncryptedItems / saveEncryptedItem / deleteEncryptedItem', () => {
  it('returns empty object when storage is empty', async () => {
    const items = await loadEncryptedItems();
    expect(items).toEqual({});
  });

  it('saves an item with the item_ prefix', async () => {
    await saveEncryptedItem('abc-123', 'encryptedblob==');
    const items = await loadEncryptedItems();
    expect(items).toEqual({ 'abc-123': 'encryptedblob==' });
  });

  it('saves multiple items and returns all of them', async () => {
    await saveEncryptedItem('id-1', 'blob1==');
    await saveEncryptedItem('id-2', 'blob2==');
    const items = await loadEncryptedItems();
    expect(items).toEqual({ 'id-1': 'blob1==', 'id-2': 'blob2==' });
  });

  it('deletes an individual item by id', async () => {
    await saveEncryptedItem('id-1', 'blob1==');
    await saveEncryptedItem('id-2', 'blob2==');
    await deleteEncryptedItem('id-1');
    const items = await loadEncryptedItems();
    expect(items).toEqual({ 'id-2': 'blob2==' });
  });

  it('deleting a non-existent item does not throw', async () => {
    await expect(deleteEncryptedItem('does-not-exist')).resolves.not.toThrow();
  });

  it('non-item_ keys do not appear in loadEncryptedItems result', async () => {
    // Directly set an unrelated key to ensure it is filtered out.
    await browserMock.storage.local.set({ vault_header: 'header', item_x: 'blobx==' });
    const items = await loadEncryptedItems();
    expect(items).toEqual({ x: 'blobx==' });
  });
});

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------

describe('loadSettings / saveSettings', () => {
  it('returns DEFAULT_SETTINGS when storage is empty', async () => {
    const settings = await loadSettings();
    expect(settings).toEqual(DEFAULT_SETTINGS);
  });

  it('round-trips settings', async () => {
    await saveSettings({ autoLockMode: 'never', autoLockMinutes: 0, themeMode: 'dark' });
    const settings = await loadSettings();
    expect(settings).toEqual({ autoLockMode: 'never', autoLockMinutes: 0, themeMode: 'dark' });
  });

  it('merges partial settings updates over existing settings', async () => {
    await saveSettings({ autoLockMode: 'never', autoLockMinutes: 0, themeMode: 'dark' });
    await saveSettings({ themeMode: 'light' });
    const settings = await loadSettings();
    expect(settings).toEqual({ autoLockMode: 'never', autoLockMinutes: 0, themeMode: 'light' });
  });

  it('merges partial updates over DEFAULT_SETTINGS when no prior save', async () => {
    await saveSettings({ themeMode: 'dark' });
    const settings = await loadSettings();
    expect(settings).toEqual({ ...DEFAULT_SETTINGS, themeMode: 'dark' });
  });
});

// ---------------------------------------------------------------------------
// PIN data (browser.storage.session — memory only)
// ---------------------------------------------------------------------------

describe('loadPinData / savePinData / updatePinAttempts / clearPinData', () => {
  const pinData = {
    wrappedDEK: 'wrappeddek==',
    salt: 'somesalt==',
    attemptsRemaining: 5,
    pinLength: 6,
    vaultId: 'vault-1',
    dekFingerprint: 'AAAAAAAAAAA=',
  };

  it('returns null when storage is empty', async () => {
    const data = await loadPinData();
    expect(data).toBeNull();
  });

  it('round-trips pin data', async () => {
    await savePinData(pinData);
    const loaded = await loadPinData();
    expect(loaded).toEqual(pinData);
  });

  it('keeps the wrapped DEK, salt and attempt counter out of storage.local', async () => {
    await savePinData(pinData);
    await updatePinAttempts(4);
    const local = await browserMock.storage.local.get(null);
    expect(JSON.stringify(local)).not.toContain('wrappeddek==');
    expect(JSON.stringify(local)).not.toContain('somesalt==');
    expect(local).not.toHaveProperty('pin_data');
    const session = await browserMock.storage.session.get(null);
    expect(JSON.stringify(session)).toContain('wrappeddek==');
  });

  it('does not survive a browser restart', async () => {
    await savePinData(pinData);
    browserMock._restartBrowser();
    expect(await loadPinData()).toBeNull();
  });

  it('ignores a malformed session record', async () => {
    await browserMock.storage.session.set({ pin_session: { salt: 'x' } });
    expect(await loadPinData()).toBeNull();
  });

  it('ignores a session record that is not bound to a vault', async () => {
    const { vaultId: _v, dekFingerprint: _f, ...unbound } = pinData;
    await browserMock.storage.session.set({ pin_session: unbound });
    expect(await loadPinData()).toBeNull();
  });

  it('withPinLock runs operations one at a time, in order', async () => {
    const order: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const first = withPinLock(async () => {
      order.push('first:start');
      await gate;
      order.push('first:end');
    });
    const second = withPinLock(async () => {
      order.push('second');
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(order).toEqual(['first:start']);
    release();
    await Promise.all([first, second]);
    expect(order).toEqual(['first:start', 'first:end', 'second']);
  });

  it('withPinLock keeps going after an operation fails', async () => {
    await expect(
      withPinLock(async () => {
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');
    await expect(withPinLock(async () => 'next')).resolves.toBe('next');
  });

  it('updatePinAttempts decrements attemptsRemaining', async () => {
    await savePinData(pinData);
    await updatePinAttempts(4);
    const loaded = await loadPinData();
    expect(loaded?.attemptsRemaining).toBe(4);
  });

  it('updatePinAttempts is a no-op when no PIN is armed', async () => {
    await updatePinAttempts(3);
    expect(await loadPinData()).toBeNull();
  });

  it('updatePinAttempts wipes pin data when attempts reach 0', async () => {
    await savePinData(pinData);
    await updatePinAttempts(0);
    const loaded = await loadPinData();
    expect(loaded).toBeNull();
  });

  it('clearPinData removes pin data', async () => {
    await savePinData(pinData);
    await clearPinData();
    const loaded = await loadPinData();
    expect(loaded).toBeNull();
  });
});

describe('pinEnabled preference (storage.local, non-secret)', () => {
  it('defaults to false', async () => {
    expect(await isPinEnabled()).toBe(false);
  });

  it('round-trips and survives a browser restart', async () => {
    await setPinEnabled(true);
    browserMock._restartBrowser();
    expect(await isPinEnabled()).toBe(true);
    await setPinEnabled(false);
    expect(await isPinEnabled()).toBe(false);
  });

  it('re-entry dismissal is per browser session', async () => {
    expect(await isPinReentryDismissed()).toBe(false);
    await dismissPinReentry();
    expect(await isPinReentryDismissed()).toBe(true);
    browserMock._restartBrowser();
    expect(await isPinReentryDismissed()).toBe(false);
  });

  it('clearPinReentryDismissed resets the dismissal', async () => {
    await dismissPinReentry();
    await clearPinReentryDismissed();
    expect(await isPinReentryDismissed()).toBe(false);
  });
});

describe('restrictSessionStorageToTrustedContexts', () => {
  it('keeps storage.session away from content scripts', async () => {
    await restrictSessionStorageToTrustedContexts();
    expect(browserMock._sessionAccessLevelCalls).toEqual([{ accessLevel: 'TRUSTED_CONTEXTS' }]);
  });

  it('tolerates browsers without setAccessLevel', async () => {
    const session = browserMock.storage.session as { setAccessLevel?: unknown };
    const original = session.setAccessLevel;
    delete session.setAccessLevel;
    try {
      await expect(restrictSessionStorageToTrustedContexts()).resolves.toBeUndefined();
    } finally {
      session.setAccessLevel = original;
    }
  });

  it('swallows a rejected setAccessLevel (the default is already TRUSTED_CONTEXTS)', async () => {
    const session = browserMock.storage.session as { setAccessLevel: unknown };
    const original = session.setAccessLevel;
    session.setAccessLevel = async () => {
      throw new Error('not supported');
    };
    try {
      await expect(restrictSessionStorageToTrustedContexts()).resolves.toBeUndefined();
    } finally {
      session.setAccessLevel = original;
    }
  });
});

describe('migrateLegacyPinStorage', () => {
  const legacy = { pinHash: 'legacywrapped==', salt: 'legacysalt==', attemptsRemaining: 3 };

  it('deletes the on-disk PIN blob and attempt counter', async () => {
    await browserMock.storage.local.set({ pin_data: legacy, pin_attempts: 3 });
    await migrateLegacyPinStorage();
    const local = await browserMock.storage.local.get(null);
    expect(local).not.toHaveProperty('pin_data');
    expect(local).not.toHaveProperty('pin_attempts');
    expect(JSON.stringify(local)).not.toContain('legacywrapped==');
  });

  it('overwrites the legacy blob before removing it (best-effort wipe)', async () => {
    await browserMock.storage.local.set({ pin_data: legacy });
    const writes: unknown[] = [];
    const originalSet = browserMock.storage.local.set;
    browserMock.storage.local.set = async (items: Record<string, unknown>) => {
      writes.push(items);
      return originalSet(items);
    };
    try {
      await migrateLegacyPinStorage();
    } finally {
      browserMock.storage.local.set = originalSet;
    }
    const overwrite = writes.find((w) => typeof w === 'object' && w !== null && 'pin_data' in w);
    expect(overwrite).toBeDefined();
    expect(JSON.stringify(overwrite)).not.toContain('legacywrapped==');
  });

  it('keeps PIN unlock "enabled" so the user is asked to re-enter it', async () => {
    await browserMock.storage.local.set({ pin_data: legacy });
    await migrateLegacyPinStorage();
    expect(await isPinEnabled()).toBe(true);
    // Nothing is armed in memory: the PIN must be re-entered after a master unlock.
    expect(await loadPinData()).toBeNull();
  });

  it('does not touch the preference when there was no legacy PIN', async () => {
    await migrateLegacyPinStorage();
    expect(await isPinEnabled()).toBe(false);
    await setPinEnabled(true);
    await migrateLegacyPinStorage();
    expect(await isPinEnabled()).toBe(true);
  });

  it('removes a stray legacy attempt counter even without a blob', async () => {
    await browserMock.storage.local.set({ pin_attempts: 2 });
    await migrateLegacyPinStorage();
    expect(await browserMock.storage.local.get('pin_attempts')).toEqual({});
    expect(await isPinEnabled()).toBe(false);
  });

  it('is idempotent', async () => {
    await browserMock.storage.local.set({ pin_data: legacy });
    await migrateLegacyPinStorage();
    await migrateLegacyPinStorage();
    expect(await isPinEnabled()).toBe(true);
    expect(await browserMock.storage.local.get('pin_data')).toEqual({});
  });
});

// ---------------------------------------------------------------------------
// Sync config
// ---------------------------------------------------------------------------

describe('loadSyncConfig / saveSyncConfig / clearSyncConfig', () => {
  it("returns default 'none' provider when storage is empty", async () => {
    const config = await loadSyncConfig();
    expect(config).toEqual({ provider: 'none' });
  });

  it('saves and loads sync config', async () => {
    const config = {
      provider: 'webdav' as const,
      webdav: {
        url: 'https://dav.example.com',
        username: 'alice',
        password: '',
      },
    };
    await saveSyncConfig(config);
    const loaded = await loadSyncConfig();
    expect(loaded).toEqual(config);
  });

  it('saves and loads google-drive config', async () => {
    await saveSyncConfig({ provider: 'google-drive' });
    const loaded = await loadSyncConfig();
    expect(loaded).toEqual({ provider: 'google-drive' });
  });

  it('clearSyncConfig resets to default none provider', async () => {
    await saveSyncConfig({ provider: 'google-drive' });
    await clearSyncConfig();
    const loaded = await loadSyncConfig();
    expect(loaded).toEqual({ provider: 'none' });
  });
});

// ---------------------------------------------------------------------------
// Encrypted sync config + migration
// ---------------------------------------------------------------------------

describe('encrypted sync config', () => {
  // Use a fixed 32-byte key for testing
  const dek = new Uint8Array(32);
  dek.fill(0xab);

  it('round-trips encrypted sync config', async () => {
    const config = {
      provider: 'webdav' as const,
      webdav: { url: 'https://dav.example.com', username: 'u', password: 'p' },
    };
    await saveSyncConfigEncrypted(config, dek);
    const loaded = await loadSyncConfigEncrypted(dek);
    expect(loaded).toEqual(config);
  });

  it('returns default when no encrypted config exists', async () => {
    const loaded = await loadSyncConfigEncrypted(dek);
    expect(loaded).toEqual({ provider: 'none' });
  });

  it('clearSyncConfigEncrypted removes encrypted config', async () => {
    await saveSyncConfigEncrypted(
      { provider: 'google-drive', googleDrive: { refreshToken: 't', clientId: 'test-id' } },
      dek,
    );
    await clearSyncConfigEncrypted();
    const loaded = await loadSyncConfigEncrypted(dek);
    expect(loaded).toEqual({ provider: 'none' });
  });
});

describe('migrateSyncConfig', () => {
  const dek = new Uint8Array(32);
  dek.fill(0xcd);

  it('returns default when no config exists at all', async () => {
    const config = await migrateSyncConfig(dek);
    expect(config).toEqual({ provider: 'none' });
  });

  it('returns encrypted config if it already exists', async () => {
    const expected = {
      provider: 'webdav' as const,
      webdav: { url: 'https://dav.example.com', username: 'u', password: 'p' },
    };
    await saveSyncConfigEncrypted(expected, dek);
    const config = await migrateSyncConfig(dek);
    expect(config).toEqual(expected);
  });

  it('migrates old flat webdav config to nested encrypted format', async () => {
    // Write old flat format directly to storage
    await browserMock.storage.local.set({
      sync_config: {
        provider: 'webdav',
        webdavUrl: 'https://old.example.com',
        webdavUsername: 'olduser',
        webdavPassword: 'oldpass',
      },
    });

    const config = await migrateSyncConfig(dek);
    expect(config).toEqual({
      provider: 'webdav',
      webdav: { url: 'https://old.example.com', username: 'olduser', password: 'oldpass' },
    });

    // Old key should be deleted
    const result = await browserMock.storage.local.get('sync_config');
    expect(result['sync_config']).toBeUndefined();

    // New encrypted key should exist and be readable
    const reloaded = await loadSyncConfigEncrypted(dek);
    expect(reloaded.provider).toBe('webdav');
  });

  it('skips migration for old config with provider none', async () => {
    await browserMock.storage.local.set({
      sync_config: { provider: 'none' },
    });
    const config = await migrateSyncConfig(dek);
    expect(config).toEqual({ provider: 'none' });
  });
});
