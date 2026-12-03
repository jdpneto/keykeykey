import * as SecureStore from 'expo-secure-store';
import * as SQLite from 'expo-sqlite';
import { Platform } from 'react-native';

// expo-secure-store's `accessGroup` option (native since SDK 53; we carried
// a pnpm patch for it on SDK 52) sets kSecAttrAccessGroup on the query.
// Without it items land in the app-private keychain group, invisible to the
// CredentialProvider appex.
//
// The access group string must be the FULLY team-prefixed form
// (e.g. "BZ7UTZY2UQ.com.keykeykey.shared"). Passing the bare suffix
// "com.keykeykey.shared" sometimes causes SecItemAdd to silently drop the
// item when the app has multiple `keychain-access-groups` entries, because
// iOS's auto-team-prefix resolution is ambiguous in that case. We read the
// prefixed value from the app's Info.plist (same key the appex uses) via the
// AppGroupPath native module.
const {
  getKeychainAccessGroup,
  saveBiometricDEKNative,
  loadBiometricDEKNative,
  deleteBiometricDEKNative,
  // eslint-disable-next-line @typescript-eslint/no-require-imports
} = require('../modules/app-group-path') as {
  getKeychainAccessGroup: () => string | null;
  saveBiometricDEKNative: (payload: string) => Promise<boolean>;
  loadBiometricDEKNative: () => Promise<string | null>;
  deleteBiometricDEKNative: () => Promise<boolean>;
};

const SHARED_KEYCHAIN_OPTIONS: SecureStore.SecureStoreOptions | undefined = (() => {
  if (Platform.OS !== 'ios') return undefined;
  const accessGroup = getKeychainAccessGroup();
  if (!accessGroup) return undefined;
  return { accessGroup };
})();

// Pre-patch builds stored items in the app-private keychain group (no access
// group specified). After the patch ships, shared-group reads return null for
// those legacy items. `migrateAndLoad` transparently fills the gap.
// Non-destructive migration: read from shared, fall back to legacy app-private
// if absent, and best-effort copy forward. We NEVER delete the legacy copy —
// a silently-failing shared-group write followed by a legacy delete can brick
// the user's vault (no readable copy anywhere). Once both the shared-write
// path is verified end-to-end and users have upgraded past it, we can add
// a separate one-shot cleanup pass.
async function migrateAndLoad(
  key: string,
  extraOptions?: SecureStore.SecureStoreOptions,
): Promise<string | null> {
  const sharedOptions = { ...extraOptions, ...SHARED_KEYCHAIN_OPTIONS };
  let sharedValue: string | null = null;
  try {
    sharedValue = await SecureStore.getItemAsync(key, sharedOptions);
  } catch (err) {
    console.warn(`[storage] shared keychain read failed for ${key}:`, err);
  }
  if (sharedValue !== null || Platform.OS !== 'ios') {
    return sharedValue;
  }
  let legacyValue: string | null;
  try {
    legacyValue = await SecureStore.getItemAsync(key, extraOptions);
  } catch (err) {
    console.warn(`[storage] legacy keychain read failed for ${key}:`, err);
    return null;
  }
  if (legacyValue === null) return null;
  // Best-effort copy forward. Errors are swallowed and the legacy entry is
  // preserved so the app continues to function from the old location.
  try {
    await SecureStore.setItemAsync(key, legacyValue, sharedOptions);
  } catch (err) {
    console.warn(`[storage] migration copy of ${key} failed:`, err);
  }
  return legacyValue;
}

// Writes to the shared group (for the appex) and again without an access
// group (the "mirror"). Where the mirror lands depends on the build: on a
// paid-team build the shared group is the first `keychain-access-groups`
// entry and therefore the default group, so the mirror write hits the same
// shared item, and expo-secure-store's SecItemUpdate fallback (no access group
// in the query) also rewrites any legacy copy that pre-shared-group builds
// left in the `$(AppIdentifierPrefix)$(CFBundleIdentifier)` group. Without
// the entitlement there is only the app's own group and both writes are the
// same. The mirror is best-effort: if it fails the shared write still holds.
async function saveShared(
  key: string,
  value: string,
  extraOptions?: SecureStore.SecureStoreOptions,
): Promise<void> {
  const sharedOptions = { ...extraOptions, ...SHARED_KEYCHAIN_OPTIONS };
  await SecureStore.setItemAsync(key, value, sharedOptions);
  if (Platform.OS === 'ios') {
    try {
      await SecureStore.setItemAsync(key, value, extraOptions);
    } catch (err) {
      console.warn(`[storage] legacy keychain write mirror failed for ${key}:`, err);
    }
  }
}

async function deleteShared(
  key: string,
  extraOptions?: SecureStore.SecureStoreOptions,
): Promise<void> {
  const sharedOptions = { ...extraOptions, ...SHARED_KEYCHAIN_OPTIONS };
  await SecureStore.deleteItemAsync(key, sharedOptions);
  if (Platform.OS === 'ios') {
    await SecureStore.deleteItemAsync(key, extraOptions);
  }
}

// iOS keychain accessibility for items that must never leave this device.
// Besides `pin_data` and `pin_attempts`, the quick-unlock flags
// (`biometric_enabled`, `quick_unlock_prompt_shown`) and the biometric
// fingerprint are device-only: they describe device-only secrets, and a copy
// restored onto a new phone without them would claim Face ID is on (sending
// the AutoFill extension to a Face ID prompt for a key that is not there) or
// that quick unlock was already offered (so the restored app never offers to
// set up a PIN or Face ID again).
// expo-secure-store defaults to kSecAttrAccessibleWhenUnlocked, which is
// *migratable*: the item goes into encrypted Finder backups, iCloud Backup and
// device-to-device migration. `pin_data` is a DEK wrapped under a short PIN, so
// a copy that leaves the device can be brute-forced offline (audit finding L3,
// docs/PQC_AUDIT_2026-12-03.md). ThisDeviceOnly items are still readable by
// the CredentialProvider appex: accessibility is independent of the
// kSecAttrAccessGroup the two processes share, and the appex runs only while
// the device is unlocked. Android ignores `keychainAccessible`.
//
// `vault_header` deliberately stays migratable. It is protected only by the
// master password (the same wrapping that goes to the WebDAV server in
// vault.enc), and a backup restore onto a new phone needs it to open the
// restored App Group database; making it device-only would lock those users
// out of their vault.
const DEVICE_ONLY_OPTIONS: SecureStore.SecureStoreOptions = {
  keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY,
};

const VAULT_HEADER_KEY = 'vault_header';
const BIOMETRIC_DEK_KEY = 'biometric_dek';
const BIOMETRIC_ENABLED_FLAG_KEY = 'biometric_enabled';
// Mirror of the fingerprint of the DEK wrapped inside `biometric_dek`. The
// biometric_dek item itself is ACL-protected (`.biometryCurrentSet`) so
// reading it triggers a Face ID prompt, which we cannot do during a silent
// master-password unlock. This sibling key has no ACL, so the main app can
// check identity without authentication. It is written without an explicit
// access group, so it lands in the first entitled group: the shared group on
// paid-team builds (where the AutoFill extension could read it), the app's own
// group otherwise. It is an 8-byte SHA-256 prefix of a random 256-bit key and
// reveals nothing usable about the DEK; it is device-only because the DEK it
// describes never leaves the device either.
const BIOMETRIC_DEK_FINGERPRINT_KEY = 'biometric_dek_fingerprint';
const VAULT_SETUP_KEY = 'vault_setup_complete';
const PIN_DATA_KEY = 'pin_data';
const PIN_ATTEMPTS_KEY = 'pin_attempts';
const QUICK_UNLOCK_PROMPT_KEY = 'quick_unlock_prompt_shown';
// Set once this device has seen `pin_data` in the shared keychain group. From
// then on a missing shared copy means it was deleted (see `loadPinData`), not
// that it was never copied forward. Device-only, like `pin_data` itself.
const PIN_DATA_SHARED_MARKER_KEY = 'pin_data_in_shared_group';
// Set once this device's keychain items have been rewritten as device-only.
// The marker is device-only too: a backup restored onto a new phone carries
// neither the marker nor the device-only items, and an old backup that still
// holds migratable copies gets migrated again on first launch.
const KEYCHAIN_DEVICE_ONLY_MIGRATION_KEY = 'keychain_device_only_v1';

// --- SecureStore helpers (small sensitive data) ---

export async function saveVaultHeader(headerBase64: string): Promise<void> {
  await saveShared(VAULT_HEADER_KEY, headerBase64);
}

export async function loadVaultHeader(): Promise<string | null> {
  return migrateAndLoad(VAULT_HEADER_KEY);
}

export async function deleteVaultHeader(): Promise<void> {
  await deleteShared(VAULT_HEADER_KEY);
}

const BIOMETRIC_DEK_WRITE_OPTIONS: SecureStore.SecureStoreOptions = {
  requireAuthentication: true,
  authenticationPrompt: 'Authenticate to unlock your vault',
};

export async function saveBiometricDEK(dekBase64: string): Promise<void> {
  // On iOS, bypass expo-secure-store: its biometric-gated write path stores
  // items with a shape (Data-encoded account + "app:auth" service) that
  // silently fails to land in a shared access group on iOS 26. The native
  // path mirrors Bitwarden iOS exactly — single generic-password item with
  // plain-string account "biometric_dek" and a SecAccessControl of
  // (.biometryCurrentSet, kSecAttrAccessibleWhenUnlockedThisDeviceOnly).
  // kSecAttrAccessible is NOT set separately: the access control already
  // carries the protection class. The native module replaces the item.
  if (Platform.OS === 'ios') {
    const ok = await saveBiometricDEKNative(dekBase64);
    if (ok) return;
    throw new Error('Failed to save biometric unlock key');
  }
  await saveShared(BIOMETRIC_DEK_KEY, dekBase64, BIOMETRIC_DEK_WRITE_OPTIONS);
}

export async function loadBiometricDEK(): Promise<string | null> {
  // Match the save path: on iOS, read the Bitwarden-shape item via the
  // native module. iOS auto-presents Face ID because the item carries an
  // ACL(.biometryCurrentSet) — no explicit LAContext dance needed here.
  if (Platform.OS === 'ios') {
    try {
      const value = await loadBiometricDEKNative();
      if (value !== null) return value;
    } catch (err) {
      console.warn('[storage] native loadBiometricDEK failed:', err);
    }
  }
  return migrateAndLoad(BIOMETRIC_DEK_KEY, BIOMETRIC_DEK_WRITE_OPTIONS);
}

export async function deleteBiometricDEK(): Promise<void> {
  if (Platform.OS === 'ios') {
    await deleteBiometricDEKNative();
  }
  await deleteShared(BIOMETRIC_DEK_KEY, BIOMETRIC_DEK_WRITE_OPTIONS);
  // Also clear the non-protected fingerprint mirror. Leaving it in place
  // would let `loadBiometricDEKFingerprint` return a fingerprint for data
  // that no longer exists.
  try {
    await SecureStore.deleteItemAsync(BIOMETRIC_DEK_FINGERPRINT_KEY);
  } catch {
    /* ignore */
  }
}

export async function saveBiometricDEKFingerprint(fingerprint: string): Promise<void> {
  await SecureStore.setItemAsync(BIOMETRIC_DEK_FINGERPRINT_KEY, fingerprint, DEVICE_ONLY_OPTIONS);
}

export async function loadBiometricDEKFingerprint(): Promise<string | null> {
  return SecureStore.getItemAsync(BIOMETRIC_DEK_FINGERPRINT_KEY);
}

// Non-sensitive "user has opted in to biometric unlock" flag. Kept separate
// from the DEK itself because the DEK entry is biometric-gated on read,
// so we cannot cheaply check whether it exists at app startup without
// triggering a biometric prompt. This flag mirrors the DEK's presence
// and can be read silently.
export async function setBiometricEnabledFlag(enabled: boolean): Promise<void> {
  if (enabled) {
    await SecureStore.setItemAsync(BIOMETRIC_ENABLED_FLAG_KEY, 'true', DEVICE_ONLY_OPTIONS);
  } else {
    await SecureStore.deleteItemAsync(BIOMETRIC_ENABLED_FLAG_KEY);
  }
}

export async function isBiometricEnabled(): Promise<boolean> {
  const val = await SecureStore.getItemAsync(BIOMETRIC_ENABLED_FLAG_KEY);
  return val === 'true';
}

// --- PIN data ---

export async function savePinData(data: string): Promise<void> {
  await saveShared(PIN_DATA_KEY, data, DEVICE_ONLY_OPTIONS);
}

// The AutoFill extension enforces its own PIN lockout by deleting `pin_data`
// and `pin_attempts`, but only in the shared group: it is not entitled to the
// main app's bundle-ID group, where builds from before the shared group left a
// legacy copy (kept in sync by every mirror write, see `saveShared`). Without
// a guard, `migrateAndLoad` would find that legacy copy, copy it forward and
// turn the PIN back on, handing whoever holds the unlocked phone a fresh set
// of guesses. So once this device has seen `pin_data` in the shared group, a
// missing shared copy means the PIN was deleted: purge every remaining copy
// (deleteShared's second delete has no access group and matches them all)
// instead of copying one forward. A lockout that happened before this build
// first ran cannot be told apart from a never-migrated PIN and is still
// copied forward.
export async function loadPinData(): Promise<string | null> {
  if (Platform.OS !== 'ios' || !SHARED_KEYCHAIN_OPTIONS) {
    return migrateAndLoad(PIN_DATA_KEY, DEVICE_ONLY_OPTIONS);
  }
  const sharedOptions = { ...DEVICE_ONLY_OPTIONS, ...SHARED_KEYCHAIN_OPTIONS };
  // Check the marker first, so no failure mode of the shared read can fall
  // through to the legacy copy once this device is known to be migrated: a
  // failed read is "unknown" and reported as no PIN (the user falls back to
  // the master password), never as a reason to copy the legacy PIN forward.
  if (await isPinDataSharedMarked()) {
    let sharedValue: string | null;
    try {
      sharedValue = await SecureStore.getItemAsync(PIN_DATA_KEY, sharedOptions);
    } catch (err) {
      console.warn('[storage] shared keychain read failed for pin_data:', err);
      return null;
    }
    if (sharedValue === null) {
      await purgeDeletedPin();
      return null;
    }
    return sharedValue;
  }
  let sharedValue: string | null = null;
  try {
    sharedValue = await SecureStore.getItemAsync(PIN_DATA_KEY, sharedOptions);
  } catch (err) {
    console.warn('[storage] shared keychain read failed for pin_data:', err);
  }
  if (sharedValue !== null) {
    await markPinDataShared();
    return sharedValue;
  }
  const value = await migrateAndLoad(PIN_DATA_KEY, DEVICE_ONLY_OPTIONS);
  if (value !== null) {
    // Only trust the copy-forward once it reads back from the shared group;
    // a silently dropped write must leave the legacy fallback in place.
    try {
      if ((await SecureStore.getItemAsync(PIN_DATA_KEY, sharedOptions)) === value) {
        await markPinDataShared();
      }
    } catch {
      /* retried on the next load */
    }
  }
  return value;
}

async function isPinDataSharedMarked(): Promise<boolean> {
  try {
    return (await SecureStore.getItemAsync(PIN_DATA_SHARED_MARKER_KEY)) === 'true';
  } catch {
    return false;
  }
}

async function markPinDataShared(): Promise<void> {
  try {
    if (await isPinDataSharedMarked()) return;
    await SecureStore.setItemAsync(PIN_DATA_SHARED_MARKER_KEY, 'true', DEVICE_ONLY_OPTIONS);
  } catch (err) {
    console.warn('[storage] could not record pin_data shared marker:', err);
  }
}

async function purgeDeletedPin(): Promise<void> {
  for (const key of [PIN_DATA_KEY, PIN_ATTEMPTS_KEY]) {
    try {
      await deleteShared(key);
    } catch (err) {
      // Still report no PIN; the marker stays, so the next load retries.
      console.warn(`[storage] could not purge legacy ${key}:`, err);
    }
  }
}

export async function deletePinData(): Promise<void> {
  await deleteShared(PIN_DATA_KEY);
}

// --- PIN attempt counter ---

export async function savePinAttempts(remaining: number): Promise<void> {
  await saveShared(PIN_ATTEMPTS_KEY, String(remaining), DEVICE_ONLY_OPTIONS);
}

// Once `pin_data` is known to live in the shared group, the shared counter
// wins: the AutoFill extension decrements it there, so a legacy copy next to
// it can only hold a stale, higher count. A missing shared counter is decided
// by the shared `pin_data`: if that is gone too, the extension locked the PIN
// out (`loadPinData` purges both). If the PIN is still there, the counter was
// simply never copied forward from a pre-shared-group build, so the legacy
// count is carried over rather than reset to a full set of attempts. If the
// keychain cannot be read, report a single remaining attempt: the caller has
// already rejected the PIN, a failed guess must still use up an attempt, and
// with one left it reaches the lockout and deletes the PIN (fail closed).
export async function loadPinAttempts(): Promise<number | null> {
  if (Platform.OS === 'ios' && SHARED_KEYCHAIN_OPTIONS && (await isPinDataSharedMarked())) {
    const sharedOptions = { ...DEVICE_ONLY_OPTIONS, ...SHARED_KEYCHAIN_OPTIONS };
    let val: string | null;
    try {
      val = await SecureStore.getItemAsync(PIN_ATTEMPTS_KEY, sharedOptions);
      if (val === null && (await SecureStore.getItemAsync(PIN_DATA_KEY, sharedOptions)) !== null) {
        val = await SecureStore.getItemAsync(PIN_ATTEMPTS_KEY, DEVICE_ONLY_OPTIONS);
        if (val !== null) {
          try {
            await SecureStore.setItemAsync(PIN_ATTEMPTS_KEY, val, sharedOptions);
          } catch (err) {
            console.warn('[storage] migration copy of pin_attempts failed:', err);
          }
        }
      }
    } catch (err) {
      console.warn('[storage] keychain read failed for pin_attempts:', err);
      return 1;
    }
    return val !== null ? parseInt(val, 10) : null;
  }
  const val = await migrateAndLoad(PIN_ATTEMPTS_KEY, DEVICE_ONLY_OPTIONS);
  return val !== null ? parseInt(val, 10) : null;
}

export async function deletePinAttempts(): Promise<void> {
  await deleteShared(PIN_ATTEMPTS_KEY);
}

// --- One-shot keychain accessibility migration (iOS) ---

// Re-save one shared+mirrored item as device-only. The shared-group copy is
// canonical, exactly as in `migrateAndLoad`. On a paid-team build the shared
// group is the default group, so the "mirror" is either that same item or a
// legacy copy that pre-shared-group builds left in the bundle-ID group. The
// AutoFill appex rewrites `pin_attempts` in the shared group only, so such a
// legacy copy can hold a stale, higher count that must never be written back
// over it. The second, group-less write goes through SecItemUpdate with no
// access group, which rewrites the class of every copy, legacy ones included.
// Unlike `saveShared`, a failed mirror write throws, so the caller retries
// next launch instead of leaving a migratable copy behind.
async function resaveSharedDeviceOnly(key: string): Promise<void> {
  const sharedOptions = { ...DEVICE_ONLY_OPTIONS, ...SHARED_KEYCHAIN_OPTIONS };
  let value = await SecureStore.getItemAsync(key, sharedOptions);
  if (value === null) {
    // Same lockout rule as `loadPinData` / `loadPinAttempts`: once `pin_data`
    // has been seen in the shared group and is now missing there, the AutoFill
    // extension deleted it. Purge the leftover legacy copies instead of
    // copying one forward. While the shared PIN still exists, a legacy-only
    // `pin_attempts` is a pre-shared-group counter and is carried over below.
    if (
      SHARED_KEYCHAIN_OPTIONS &&
      (await isPinDataSharedMarked()) &&
      (await SecureStore.getItemAsync(PIN_DATA_KEY, sharedOptions)) === null
    ) {
      await deleteShared(key);
      return;
    }
    value = await SecureStore.getItemAsync(key, DEVICE_ONLY_OPTIONS);
  }
  if (value === null) return;
  // expo-secure-store's set() hits errSecDuplicateItem for an existing item
  // and falls through to SecItemUpdate, which rewrites kSecAttrAccessible
  // whenever `keychainAccessible` is passed (SecureStoreModule.swift
  // update()). No delete-then-add window in which the PIN could be lost.
  await SecureStore.setItemAsync(key, value, sharedOptions);
  await SecureStore.setItemAsync(key, value, DEVICE_ONLY_OPTIONS);
}

/**
 * Rewrite keychain items that older builds stored as migratable
 * (kSecAttrAccessibleWhenUnlocked) as WHEN_UNLOCKED_THIS_DEVICE_ONLY, keeping
 * their values. Runs once per device; a failure (e.g. the keychain is
 * unavailable because the app launched while the device was locked) is
 * logged and retried on the next launch. Never throws. No-op off iOS.
 *
 * This only changes the items on this device. Encrypted Finder backups,
 * iCloud backups and device-to-device transfers made before the upgrade still
 * hold the migratable `pin_data`, which wraps the current vault DEK under a
 * short PIN. Changing or removing the PIN does not help, because the DEK stays
 * the same; only rotating the vault DEK makes those copies useless (residual
 * risk recorded under L3 in docs/PQC_AUDIT_2026-12-03.md).
 */
export async function migrateKeychainAccessibility(): Promise<void> {
  if (Platform.OS !== 'ios') return;
  try {
    if ((await SecureStore.getItemAsync(KEYCHAIN_DEVICE_ONLY_MIGRATION_KEY)) === 'done') return;

    await resaveSharedDeviceOnly(PIN_DATA_KEY);
    await resaveSharedDeviceOnly(PIN_ATTEMPTS_KEY);
    for (const key of [
      BIOMETRIC_DEK_FINGERPRINT_KEY,
      BIOMETRIC_ENABLED_FLAG_KEY,
      QUICK_UNLOCK_PROMPT_KEY,
    ]) {
      const value = await SecureStore.getItemAsync(key);
      if (value !== null) await SecureStore.setItemAsync(key, value, DEVICE_ONLY_OPTIONS);
    }

    await SecureStore.setItemAsync(KEYCHAIN_DEVICE_ONLY_MIGRATION_KEY, 'done', DEVICE_ONLY_OPTIONS);
  } catch (err) {
    console.warn('[storage] keychain accessibility migration failed; will retry:', err);
  }
}

// --- Quick unlock prompt flag ---

export async function setQuickUnlockPromptShown(shown: boolean): Promise<void> {
  if (shown) {
    await SecureStore.setItemAsync(QUICK_UNLOCK_PROMPT_KEY, 'true', DEVICE_ONLY_OPTIONS);
  } else {
    await SecureStore.deleteItemAsync(QUICK_UNLOCK_PROMPT_KEY);
  }
}

export async function isQuickUnlockPromptShown(): Promise<boolean> {
  const val = await SecureStore.getItemAsync(QUICK_UNLOCK_PROMPT_KEY);
  return val === 'true';
}

export async function setVaultSetupComplete(complete: boolean): Promise<void> {
  if (complete) {
    await SecureStore.setItemAsync(VAULT_SETUP_KEY, 'true');
  } else {
    await SecureStore.deleteItemAsync(VAULT_SETUP_KEY);
  }
}

export async function isVaultSetupComplete(): Promise<boolean> {
  const val = await SecureStore.getItemAsync(VAULT_SETUP_KEY);
  return val === 'true';
}

// --- SQLite helpers (encrypted vault items) ---

let db: SQLite.SQLiteDatabase | null = null;

const APP_GROUP_ID = 'group.com.keykeykey.shared';

// The SQLite DB must live in the App Group container so the CredentialProvider
// appex can read it. Earlier builds silently fell back to the app-private
// FileSystem.documentDirectory because the AppGroupPath native module wasn't
// autolinked — so real users have a populated DB at the old path and an empty
// one at the new path. On first call after the fix ships, copy the old file
// into place before opening, so the user's items keep working.
async function migrateLegacyDBIfNeeded(newPath: string): Promise<void> {
  if (Platform.OS !== 'ios') return;
  // Lazy: only the iOS migration path needs the legacy FileSystem API.
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const FileSystem = require('expo-file-system/legacy');
  const legacyPath = `${FileSystem.documentDirectory}SQLite/keykeykey.db`;
  // Earlier builds passed the absolute App Group path as the first arg to
  // `openDatabaseAsync`, which expo-sqlite interprets as a RELATIVE path
  // under the hardcoded `Documents/SQLite/` prefix. The result was that the
  // user's DB ended up nested at
  //   Documents/SQLite<absoluteAppGroupPath>/keykeykey.db
  // inside the app sandbox — invisible to the CredentialProvider appex and
  // to any explicit App Group reads. `newPath` is the correct App Group
  // path; derive the misplaced sandbox location by prepending it with
  // `Documents/SQLite`.
  const nestedSandboxPath = `${FileSystem.documentDirectory}SQLite${newPath}`;
  try {
    const [newInfo, legacyInfo, nestedInfo] = await Promise.all([
      FileSystem.getInfoAsync(newPath),
      FileSystem.getInfoAsync(legacyPath),
      FileSystem.getInfoAsync(nestedSandboxPath),
    ]);
    console.log('[storage] migration check', {
      newPath,
      newExists: newInfo.exists,
      legacyPath,
      legacyExists: legacyInfo.exists,
      nestedSandboxPath,
      nestedExists: nestedInfo.exists,
    });
    if (newInfo.exists) {
      console.log('[storage] migration: target exists, skipping');
      return;
    }
    // Prefer the nested-sandbox DB — it's the one with recent user data from
    // the broken build. Fall back to the original pre-fix legacy path.
    const source = nestedInfo.exists ? nestedSandboxPath : legacyInfo.exists ? legacyPath : null;
    if (!source) {
      console.log('[storage] migration: no source DB found');
      return;
    }
    console.log('[storage] migration: copying from', source, 'to', newPath);
    await FileSystem.copyAsync({ from: source, to: newPath });
    console.log('[storage] migration: copy complete');
  } catch (err) {
    console.warn('[storage] legacy DB migration failed:', err);
  }
}

export async function getDB(): Promise<SQLite.SQLiteDatabase> {
  if (!db) {
    // `openDatabaseAsync` treats its first argument as a RELATIVE path under
    // the hardcoded `Documents/SQLite/` subdirectory of the app sandbox —
    // passing an absolute path creates the DB nested at
    // `Documents/SQLite/<absolutePath>/keykeykey.db` inside the app sandbox
    // (NOT at the absolute location), which the CredentialProvider appex
    // cannot see. Use the third `directory` parameter to actually land the
    // DB in the App Group container on iOS.
    const dbName = 'keykeykey.db';
    let dbDirectory: string | undefined;

    if (Platform.OS === 'ios') {
      try {
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        const { getAppGroupContainerPath } = require('../modules/app-group-path');
        const containerPath = getAppGroupContainerPath(APP_GROUP_ID);
        console.log('[storage] iOS containerPath:', containerPath);
        if (containerPath) {
          // Store inside `Library/` because iOS App Group containers back
          // up most subdirectories but prefer non-root locations for app
          // data. The CredentialProvider extension's DatabaseReader looks
          // here first (and falls back to the container root for legacy
          // installs).
          dbDirectory = `${containerPath}/Library`;
          await migrateLegacyDBIfNeeded(`${dbDirectory}/keykeykey.db`);
        }
      } catch (err) {
        console.warn('[storage] AppGroupPath module error:', err);
      }
    }

    console.log('[storage] opening DB name=', dbName, 'directory=', dbDirectory);
    db = await SQLite.openDatabaseAsync(dbName, undefined, dbDirectory);
    await db.execAsync('PRAGMA journal_mode=WAL;');
    await db.execAsync(`
      CREATE TABLE IF NOT EXISTS vault_items (
        id TEXT PRIMARY KEY NOT NULL,
        type TEXT NOT NULL,
        encrypted_data TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
    `);
  }
  return db;
}

/**
 * Drop the cached SQLite handle so the next `getDB()` opens a fresh one.
 *
 * The CredentialProvider appex reads the same on-disk database in its own
 * process. When the main app is backgrounded, the appex may open (read-only)
 * and close the DB, and iOS may also suspend the main app's JS runtime and
 * release OS-level handles out from under us. On return to foreground,
 * reusing the cached handle can lead to subtly wrong results (we saw a case
 * where `SELECT * FROM vault_items` returned an empty set even though the
 * on-disk DB had 507 rows). Forcing a fresh open on every foreground gives
 * us a clean connection.
 */
export async function closeDB(): Promise<void> {
  if (!db) return;
  try {
    await db.closeAsync();
  } catch (err) {
    console.warn('[storage] closeDB failed:', err);
  } finally {
    db = null;
  }
}

export type StoredItem = {
  id: string;
  type: string;
  encrypted_data: string;
  created_at: string;
  updated_at: string;
};

export async function saveEncryptedItem(
  id: string,
  type: string,
  encryptedDataBase64: string,
  createdAt: string,
  updatedAt: string,
): Promise<void> {
  const database = await getDB();
  await database.runAsync(
    `INSERT OR REPLACE INTO vault_items (id, type, encrypted_data, created_at, updated_at) VALUES (?, ?, ?, ?, ?)`,
    [id, type, encryptedDataBase64, createdAt, updatedAt],
  );
}

export async function loadAllEncryptedItems(): Promise<StoredItem[]> {
  const database = await getDB();
  return database.getAllAsync<StoredItem>('SELECT * FROM vault_items ORDER BY updated_at DESC');
}

export async function deleteEncryptedItem(id: string): Promise<void> {
  const database = await getDB();
  await database.runAsync('DELETE FROM vault_items WHERE id = ?', [id]);
}

export async function deleteAllEncryptedItems(): Promise<void> {
  const database = await getDB();
  await database.runAsync('DELETE FROM vault_items');
}
