/**
 * Persistence layer for KeyKeyKey extension.
 *
 * browser.storage.local (on disk):
 *   vault_header       — serialised vault header string (base64)
 *   item_<id>          — encrypted vault item blob (one key per item)
 *   settings           — JSON-serialised Settings object
 *   pin_enabled        — non-secret boolean: the user turned PIN unlock on
 *   sync_config        — JSON-serialised SyncConfig object
 *
 * browser.storage.session (memory only, cleared when the browser closes):
 *   pin_session            — PinData: PIN-wrapped DEK, salt, attempt counter
 *   pin_reentry_dismissed  — the user said "not now" to re-entering the PIN
 *
 * The PIN-wrapped DEK must never reach storage.local. A PIN has so little
 * entropy that anyone with a copy of the browser profile could try every PIN
 * offline (finding H1 in docs/PQC_AUDIT_2026-12-03.md); the attempt counter
 * cannot stop that because it sits in the same storage. Keeping both in
 * memory means PIN unlock lasts for one browser session.
 */

import browser from 'webextension-polyfill';
import { DEFAULT_SETTINGS } from '../lib/messages.js';
import type { Settings, SyncConfig } from '../lib/messages.js';
import { encryptSyncConfig, decryptSyncConfig, DEFAULT_SYNC_CONFIG } from '@keykeykey/core/sync';
import type { PlatformStorage } from '@keykeykey/core/sync';
import { toBase64, fromBase64 } from '@keykeykey/core/utils';

// ---------------------------------------------------------------------------
// Internal constants
// ---------------------------------------------------------------------------

const KEY_VAULT_HEADER = 'vault_header';
const KEY_SETTINGS = 'settings';
const KEY_PIN_ENABLED = 'pin_enabled';
const SESSION_KEY_PIN = 'pin_session';
const SESSION_KEY_PIN_REENTRY_DISMISSED = 'pin_reentry_dismissed';
/** Pre-H1 on-disk PIN keys; only read by migrateLegacyPinStorage. */
const LEGACY_KEY_PIN_DATA = 'pin_data';
const LEGACY_KEY_PIN_ATTEMPTS = 'pin_attempts';
const KEY_SYNC_CONFIG = 'sync_config';
const ITEM_PREFIX = 'item_';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** PIN unlock state, kept in browser.storage.session only. */
export interface PinData {
  /** DEK wrapped with the PIN-derived KEK (base64 XChaCha20-Poly1305 ciphertext). */
  wrappedDEK: string;
  /** Argon2id salt (base64). */
  salt: string;
  /**
   * Wrong-PIN guesses left. An attempt is taken before the KDF runs, so 0 can
   * be left behind by an unlock that never finished; that counts as a lockout.
   */
  attemptsRemaining: number;
  /** Digit count, so the PIN pad can submit on the last digit. */
  pinLength: number;
  /** `vaultId` of the header the PIN was set against. */
  vaultId: string;
  /** dekFingerprint() of the wrapped DEK, to spot a PIN that wraps a stale DEK. */
  dekFingerprint: string;
}

// ---------------------------------------------------------------------------
// Vault header
// ---------------------------------------------------------------------------

export async function loadVaultHeader(): Promise<string | null> {
  const result = await browser.storage.local.get(KEY_VAULT_HEADER);
  const value = result[KEY_VAULT_HEADER];
  return typeof value === 'string' ? value : null;
}

export async function saveVaultHeader(header: string): Promise<void> {
  await browser.storage.local.set({ [KEY_VAULT_HEADER]: header });
}

// ---------------------------------------------------------------------------
// Encrypted items  (one key per item: item_<id>)
// ---------------------------------------------------------------------------

export async function loadEncryptedItems(): Promise<Record<string, string>> {
  // Fetch everything and filter to item_ keys.
  const all = await browser.storage.local.get(null);
  const items: Record<string, string> = {};
  for (const [key, value] of Object.entries(all)) {
    if (key.startsWith(ITEM_PREFIX) && typeof value === 'string') {
      items[key.slice(ITEM_PREFIX.length)] = value;
    }
  }
  return items;
}

export async function saveEncryptedItem(id: string, blob: string): Promise<void> {
  await browser.storage.local.set({ [`${ITEM_PREFIX}${id}`]: blob });
}

export async function deleteEncryptedItem(id: string): Promise<void> {
  await browser.storage.local.remove(`${ITEM_PREFIX}${id}`);
}

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------

export async function loadSettings(): Promise<Settings> {
  const result = await browser.storage.local.get(KEY_SETTINGS);
  const stored = result[KEY_SETTINGS];
  if (stored && typeof stored === 'object' && !Array.isArray(stored)) {
    return { ...DEFAULT_SETTINGS, ...(stored as Partial<Settings>) };
  }
  return { ...DEFAULT_SETTINGS };
}

export async function saveSettings(updates: Partial<Settings>): Promise<void> {
  const current = await loadSettings();
  const merged: Settings = { ...current, ...updates };
  await browser.storage.local.set({ [KEY_SETTINGS]: merged });
}

// ---------------------------------------------------------------------------
// PIN data (browser.storage.session — memory only)
// ---------------------------------------------------------------------------

function isPinData(value: unknown): value is PinData {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v.wrappedDEK === 'string' &&
    typeof v.salt === 'string' &&
    typeof v.attemptsRemaining === 'number' &&
    typeof v.pinLength === 'number' &&
    typeof v.vaultId === 'string' &&
    typeof v.dekFingerprint === 'string'
  );
}

let pinQueue: Promise<unknown> = Promise.resolve();

/**
 * Run PIN operations one at a time. The background answers messages
 * concurrently, and every PIN operation reads the session PinData, awaits
 * (Argon2id), then writes it back: without this, parallel UNLOCK_PIN calls
 * would all start from the same attempt counter and get around the lockout.
 */
export function withPinLock<T>(fn: () => Promise<T>): Promise<T> {
  const run = pinQueue.then(fn);
  pinQueue = run.catch(() => undefined);
  return run;
}

export async function loadPinData(): Promise<PinData | null> {
  const result = await browser.storage.session.get(SESSION_KEY_PIN);
  const stored = result[SESSION_KEY_PIN];
  return isPinData(stored) ? stored : null;
}

export async function savePinData(data: PinData): Promise<void> {
  await browser.storage.session.set({ [SESSION_KEY_PIN]: data });
}

export async function updatePinAttempts(attemptsRemaining: number): Promise<void> {
  if (attemptsRemaining <= 0) {
    await clearPinData();
    return;
  }
  const current = await loadPinData();
  if (current === null) return;
  await savePinData({ ...current, attemptsRemaining });
}

export async function clearPinData(): Promise<void> {
  await browser.storage.session.remove(SESSION_KEY_PIN);
}

/**
 * Keep storage.session out of content scripts. TRUSTED_CONTEXTS is already the
 * default; setting it explicitly documents the requirement and guards against
 * a future call that widens it. Firefox may not implement setAccessLevel; its
 * content scripts cannot read storage.session there either.
 */
export async function restrictSessionStorageToTrustedContexts(): Promise<void> {
  const session = browser.storage.session as unknown as {
    setAccessLevel?: (options: { accessLevel: 'TRUSTED_CONTEXTS' }) => Promise<void>;
  };
  if (typeof session.setAccessLevel !== 'function') return;
  try {
    await session.setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' });
  } catch {
    // The default access level is TRUSTED_CONTEXTS; nothing to fall back to.
  }
}

// ---------------------------------------------------------------------------
// PIN preference (browser.storage.local — non-secret)
// ---------------------------------------------------------------------------

/**
 * Whether the user turned PIN unlock on. Survives restarts so the popup can
 * ask for the PIN again after the next master-password unlock; holds nothing
 * that helps an attacker.
 */
export async function isPinEnabled(): Promise<boolean> {
  const result = await browser.storage.local.get(KEY_PIN_ENABLED);
  return result[KEY_PIN_ENABLED] === true;
}

export async function setPinEnabled(enabled: boolean): Promise<void> {
  if (enabled) {
    await browser.storage.local.set({ [KEY_PIN_ENABLED]: true });
  } else {
    await browser.storage.local.remove(KEY_PIN_ENABLED);
  }
}

export async function isPinReentryDismissed(): Promise<boolean> {
  const result = await browser.storage.session.get(SESSION_KEY_PIN_REENTRY_DISMISSED);
  return result[SESSION_KEY_PIN_REENTRY_DISMISSED] === true;
}

export async function dismissPinReentry(): Promise<void> {
  await browser.storage.session.set({ [SESSION_KEY_PIN_REENTRY_DISMISSED]: true });
}

export async function clearPinReentryDismissed(): Promise<void> {
  await browser.storage.session.remove(SESSION_KEY_PIN_REENTRY_DISMISSED);
}

// ---------------------------------------------------------------------------
// Legacy PIN migration (storage.local → nothing)
// ---------------------------------------------------------------------------

/**
 * Remove the PIN-wrapped DEK and attempt counter that releases up to 0.0.1
 * kept in storage.local. They cannot be moved to storage.session (the
 * extension starts locked, so there is no DEK to re-wrap and no PIN to wrap it
 * with), so they are deleted and `pin_enabled` is set: after the next
 * master-password unlock the popup asks the user to re-enter their PIN.
 *
 * The blob is overwritten before it is removed. That is best effort only:
 * the browser's storage backend may keep old copies on disk until compaction.
 */
export async function migrateLegacyPinStorage(): Promise<void> {
  const result = await browser.storage.local.get([LEGACY_KEY_PIN_DATA, LEGACY_KEY_PIN_ATTEMPTS]);
  const legacy = result[LEGACY_KEY_PIN_DATA];
  const hadLegacyPin = legacy !== undefined && legacy !== null;
  if (!hadLegacyPin && !(LEGACY_KEY_PIN_ATTEMPTS in result)) return;

  if (hadLegacyPin) {
    const filler = '0'.repeat(JSON.stringify(legacy).length);
    await browser.storage.local.set({
      [LEGACY_KEY_PIN_DATA]: { pinHash: filler, salt: filler, attemptsRemaining: 0 },
    });
  }
  await browser.storage.local.remove([LEGACY_KEY_PIN_DATA, LEGACY_KEY_PIN_ATTEMPTS]);
  if (hadLegacyPin) await setPinEnabled(true);
}

// ---------------------------------------------------------------------------
// Sync config (legacy unencrypted — kept for migration)
// ---------------------------------------------------------------------------

export async function loadSyncConfig(): Promise<SyncConfig> {
  const result = await browser.storage.local.get(KEY_SYNC_CONFIG);
  const stored = result[KEY_SYNC_CONFIG];
  if (stored && typeof stored === 'object' && !Array.isArray(stored)) {
    return stored as SyncConfig;
  }
  return { ...DEFAULT_SYNC_CONFIG };
}

export async function saveSyncConfig(config: SyncConfig): Promise<void> {
  await browser.storage.local.set({ [KEY_SYNC_CONFIG]: config });
}

export async function clearSyncConfig(): Promise<void> {
  await browser.storage.local.remove(KEY_SYNC_CONFIG);
}

// ---------------------------------------------------------------------------
// Sync config (encrypted with DEK)
// ---------------------------------------------------------------------------

const KEY_SYNC_CONFIG_ENCRYPTED = 'sync_config_encrypted';

export async function saveSyncConfigEncrypted(config: SyncConfig, dek: Uint8Array): Promise<void> {
  const encrypted = encryptSyncConfig(config, dek);
  const base64 = toBase64(encrypted);
  await browser.storage.local.set({ [KEY_SYNC_CONFIG_ENCRYPTED]: base64 });
}

export async function clearSyncConfigEncrypted(): Promise<void> {
  await browser.storage.local.remove(KEY_SYNC_CONFIG_ENCRYPTED);
}

export async function loadSyncConfigEncrypted(dek: Uint8Array): Promise<SyncConfig> {
  const result = await browser.storage.local.get(KEY_SYNC_CONFIG_ENCRYPTED);
  const base64 = result[KEY_SYNC_CONFIG_ENCRYPTED];
  if (!base64 || typeof base64 !== 'string') return { ...DEFAULT_SYNC_CONFIG };
  try {
    const data = fromBase64(base64);
    return decryptSyncConfig(data, dek);
  } catch {
    return { ...DEFAULT_SYNC_CONFIG };
  }
}

// ---------------------------------------------------------------------------
// Sync config migration (flat unencrypted → nested encrypted)
// ---------------------------------------------------------------------------

export async function migrateSyncConfig(dek: Uint8Array): Promise<SyncConfig> {
  // Check for new encrypted format first
  const encrypted = await loadSyncConfigEncrypted(dek);
  if (encrypted.provider !== 'none') return encrypted;

  // Check for old unencrypted flat format
  const result = await browser.storage.local.get(KEY_SYNC_CONFIG);
  const old = result[KEY_SYNC_CONFIG] as Record<string, unknown> | undefined;
  if (!old || typeof old !== 'object' || old.provider === 'none') {
    return { ...DEFAULT_SYNC_CONFIG };
  }

  // Convert flat to nested
  const config: SyncConfig = { provider: old.provider as SyncConfig['provider'] };
  if (old.provider === 'webdav') {
    config.webdav = {
      url: (old.webdavUrl as string) ?? '',
      username: (old.webdavUsername as string) ?? '',
      password: (old.webdavPassword as string) ?? '',
    };
  }

  // Save in new format and delete old
  await saveSyncConfigEncrypted(config, dek);
  await browser.storage.local.remove(KEY_SYNC_CONFIG);

  return config;
}

// ---------------------------------------------------------------------------
// PlatformStorage implementation for SyncLifecycle
// ---------------------------------------------------------------------------

const KEY_VAULT_SETUP_COMPLETE = 'vault_setup_complete';

export function createExtensionPlatformStorage(): PlatformStorage {
  return {
    async loadSyncConfigFile(): Promise<Uint8Array | null> {
      const result = await browser.storage.local.get(KEY_SYNC_CONFIG_ENCRYPTED);
      const base64 = result[KEY_SYNC_CONFIG_ENCRYPTED];
      if (!base64 || typeof base64 !== 'string') return null;
      return fromBase64(base64);
    },

    async saveSyncConfigFile(data: Uint8Array): Promise<void> {
      const base64 = toBase64(data);
      await browser.storage.local.set({ [KEY_SYNC_CONFIG_ENCRYPTED]: base64 });
    },

    async deleteSyncConfigFile(): Promise<void> {
      await browser.storage.local.remove(KEY_SYNC_CONFIG_ENCRYPTED);
    },

    async saveEncryptedItem(
      id: string,
      _type: string,
      encryptedBase64: string,
      _createdAt: string,
      _updatedAt: string,
    ): Promise<void> {
      // Store as plain base64 string under item_<id> for backward compatibility
      // with the existing loadEncryptedItems / saveEncryptedItem functions.
      await browser.storage.local.set({ [`${ITEM_PREFIX}${id}`]: encryptedBase64 });
    },

    async loadAllEncryptedItems(): Promise<Array<{ id: string; encrypted_data: string }>> {
      const all = await browser.storage.local.get(null);
      const items: Array<{ id: string; encrypted_data: string }> = [];
      for (const [key, value] of Object.entries(all)) {
        if (key.startsWith(ITEM_PREFIX) && typeof value === 'string') {
          items.push({ id: key.slice(ITEM_PREFIX.length), encrypted_data: value });
        }
      }
      return items;
    },

    async deleteAllItems(): Promise<void> {
      const all = await browser.storage.local.get(null);
      const itemKeys = Object.keys(all).filter((k) => k.startsWith(ITEM_PREFIX));
      if (itemKeys.length > 0) {
        await browser.storage.local.remove(itemKeys);
      }
    },

    async saveVaultHeader(headerBase64: string): Promise<void> {
      await browser.storage.local.set({ [KEY_VAULT_HEADER]: headerBase64 });
    },

    async loadVaultHeader(): Promise<string | null> {
      const result = await browser.storage.local.get(KEY_VAULT_HEADER);
      const value = result[KEY_VAULT_HEADER];
      return typeof value === 'string' ? value : null;
    },

    async setVaultSetupComplete(complete: boolean): Promise<void> {
      await browser.storage.local.set({ [KEY_VAULT_SETUP_COMPLETE]: complete });
    },
  };
}
