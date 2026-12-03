import { Platform } from 'react-native';
import * as SecureStoreModule from 'expo-secure-store';
import {
  saveVaultHeader,
  savePinData,
  loadPinData,
  savePinAttempts,
  loadPinAttempts,
  saveBiometricDEKFingerprint,
  migrateKeychainAccessibility,
  setQuickUnlockPromptShown,
  isQuickUnlockPromptShown,
  setBiometricEnabledFlag,
  isBiometricEnabled,
} from '../../lib/storage';

// Audit finding L3 (docs/PQC_AUDIT_2026-12-03.md): on iOS, `pin_data` and
// `pin_attempts` were written with expo-secure-store's default
// kSecAttrAccessibleWhenUnlocked, i.e. migratable into device backups. They
// must be WHEN_UNLOCKED_THIS_DEVICE_ONLY, and items written by older builds
// must be re-saved once so the accessibility class is rewritten in place.

const TEST_ACCESS_GROUP = 'TESTTEAM.com.keykeykey.shared';
jest.mock('../../modules/app-group-path', () => ({
  getAppGroupContainerPath: jest.fn(() => null),
  getKeychainAccessGroup: jest.fn(() => TEST_ACCESS_GROUP),
  saveBiometricDEKNative: jest.fn(async () => false),
  loadBiometricDEKNative: jest.fn(async () => null),
  deleteBiometricDEKNative: jest.fn(async () => true),
  runKeychainDiagnostic: jest.fn(() => ''),
}));

// Keychain model: items are bucketed by access group ('' = no access group
// passed). Each bucket also records the accessibility class it was last
// written with, so tests can assert what would land in the keychain.
//
// This is a simplification. On a real paid-team build the shared group is
// listed first in `keychain-access-groups`, so it is the default group: a
// write without an access group lands in the shared group too, and a query or
// SecItemUpdate without one matches the item in every entitled group. The ''
// bucket therefore stands for the legacy copy that pre-shared-group builds
// left in the `$(AppIdentifierPrefix)$(CFBundleIdentifier)` group, which the
// AutoFill extension is not entitled to see.
const MIGRATABLE = 'WHEN_UNLOCKED (default)';
type Entry = { value: string; accessible: string };
const keychain: Record<string, Entry> = {};
const bucket = (key: string, options?: { accessGroup?: string }) =>
  `${options?.accessGroup ?? ''}::${key}`;

jest.mock('expo-secure-store', () => ({
  WHEN_UNLOCKED: 'WHEN_UNLOCKED',
  WHEN_UNLOCKED_THIS_DEVICE_ONLY: 'WHEN_UNLOCKED_THIS_DEVICE_ONLY',
  setItemAsync: jest.fn(
    async (
      key: string,
      value: string,
      options?: { accessGroup?: string; keychainAccessible?: string },
    ) => {
      keychain[bucket(key, options)] = {
        value,
        accessible: options?.keychainAccessible ?? 'WHEN_UNLOCKED (default)',
      };
    },
  ),
  getItemAsync: jest.fn(
    async (key: string, options?: { accessGroup?: string }) =>
      keychain[bucket(key, options)]?.value ?? null,
  ),
  deleteItemAsync: jest.fn(async (key: string, options?: { accessGroup?: string }) => {
    delete keychain[bucket(key, options)];
  }),
}));

jest.mock('expo-sqlite', () => ({ openDatabaseAsync: jest.fn() }));

const DEVICE_ONLY = 'WHEN_UNLOCKED_THIS_DEVICE_ONLY';
const SecureStore = SecureStoreModule as unknown as {
  getItemAsync: jest.Mock;
  setItemAsync: jest.Mock;
};
const shared = (key: string) => keychain[`${TEST_ACCESS_GROUP}::${key}`];
const legacy = (key: string) => keychain[`::${key}`];
const seedLegacyBuild = (key: string, value: string, where: 'shared' | 'legacy' | 'both') => {
  if (where !== 'legacy') {
    keychain[`${TEST_ACCESS_GROUP}::${key}`] = { value, accessible: MIGRATABLE };
  }
  if (where !== 'shared') keychain[`::${key}`] = { value, accessible: MIGRATABLE };
};

describe('storage — iOS keychain accessibility (audit L3)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    Object.keys(keychain).forEach((k) => delete keychain[k]);
  });

  describe('new writes', () => {
    it('writes pin_data as WHEN_UNLOCKED_THIS_DEVICE_ONLY to the shared group and the mirror', async () => {
      await savePinData('{"wrappedDEK":"x"}');
      expect(shared('pin_data')).toEqual({ value: '{"wrappedDEK":"x"}', accessible: DEVICE_ONLY });
      expect(legacy('pin_data')).toEqual({ value: '{"wrappedDEK":"x"}', accessible: DEVICE_ONLY });
      expect(await loadPinData()).toBe('{"wrappedDEK":"x"}');
    });

    it('writes pin_attempts as WHEN_UNLOCKED_THIS_DEVICE_ONLY to the shared group and the mirror', async () => {
      await savePinAttempts(4);
      expect(shared('pin_attempts')).toEqual({ value: '4', accessible: DEVICE_ONLY });
      expect(legacy('pin_attempts')).toEqual({ value: '4', accessible: DEVICE_ONLY });
      expect(await loadPinAttempts()).toBe(4);
    });

    it('writes the biometric DEK fingerprint mirror as device-only, like the DEK it describes', async () => {
      await saveBiometricDEKFingerprint('fp==');
      expect(legacy('biometric_dek_fingerprint')).toEqual({
        value: 'fp==',
        accessible: DEVICE_ONLY,
      });
    });

    it('keeps vault_header migratable: a backup restore needs it to open the restored vault', async () => {
      await saveVaultHeader('hdr');
      expect(shared('vault_header')?.accessible).toBe(MIGRATABLE);
      expect(legacy('vault_header')?.accessible).toBe(MIGRATABLE);
    });

    it('copies a legacy-only pin_data forward into the shared group as device-only', async () => {
      seedLegacyBuild('pin_data', 'old-pin', 'legacy');
      expect(await loadPinData()).toBe('old-pin');
      expect(shared('pin_data')).toEqual({ value: 'old-pin', accessible: DEVICE_ONLY });
    });
  });

  describe('migrateKeychainAccessibility', () => {
    it('re-saves existing pin_data, pin_attempts and fingerprint as device-only without changing values', async () => {
      seedLegacyBuild('pin_data', 'pin-json', 'both');
      seedLegacyBuild('pin_attempts', '3', 'both');
      seedLegacyBuild('biometric_dek_fingerprint', 'fp==', 'legacy');

      await migrateKeychainAccessibility();

      for (const key of ['pin_data', 'pin_attempts']) {
        expect(shared(key)?.accessible).toBe(DEVICE_ONLY);
        expect(legacy(key)?.accessible).toBe(DEVICE_ONLY);
      }
      expect(shared('pin_data')?.value).toBe('pin-json');
      expect(legacy('pin_data')?.value).toBe('pin-json');
      expect(await loadPinAttempts()).toBe(3);
      expect(legacy('biometric_dek_fingerprint')).toEqual({
        value: 'fp==',
        accessible: DEVICE_ONLY,
      });
    });

    it('does not touch vault_header', async () => {
      seedLegacyBuild('vault_header', 'hdr', 'both');
      await migrateKeychainAccessibility();
      expect(shared('vault_header')).toEqual({ value: 'hdr', accessible: MIGRATABLE });
      expect(legacy('vault_header')).toEqual({ value: 'hdr', accessible: MIGRATABLE });
    });

    it('uses the shared-group attempt counter as canonical so a stale legacy copy cannot reset it', async () => {
      // The AutoFill appex rewrites pin_attempts in the shared group only, so
      // a legacy copy in the bundle-ID group can lag behind with a higher
      // count.
      keychain[`${TEST_ACCESS_GROUP}::pin_attempts`] = { value: '1', accessible: MIGRATABLE };
      keychain['::pin_attempts'] = { value: '5', accessible: MIGRATABLE };

      await migrateKeychainAccessibility();

      expect(shared('pin_attempts')).toEqual({ value: '1', accessible: DEVICE_ONLY });
      expect(legacy('pin_attempts')).toEqual({ value: '1', accessible: DEVICE_ONLY });
    });

    it('copies a legacy-only item forward and migrates it', async () => {
      seedLegacyBuild('pin_data', 'legacy-pin', 'legacy');
      await migrateKeychainAccessibility();
      expect(shared('pin_data')).toEqual({ value: 'legacy-pin', accessible: DEVICE_ONLY });
      expect(legacy('pin_data')).toEqual({ value: 'legacy-pin', accessible: DEVICE_ONLY });
    });

    it('creates nothing when no PIN or fingerprint exists', async () => {
      await migrateKeychainAccessibility();
      expect(shared('pin_data')).toBeUndefined();
      expect(legacy('pin_data')).toBeUndefined();
      expect(shared('pin_attempts')).toBeUndefined();
      expect(legacy('biometric_dek_fingerprint')).toBeUndefined();
    });

    it('runs once: a completed migration is not repeated on the next launch', async () => {
      seedLegacyBuild('pin_data', 'pin-json', 'both');
      await migrateKeychainAccessibility();

      SecureStore.setItemAsync.mockClear();
      await migrateKeychainAccessibility();

      expect(SecureStore.setItemAsync).not.toHaveBeenCalled();
    });

    it('stores its completion marker as device-only so a restored backup re-runs it', async () => {
      await migrateKeychainAccessibility();
      const marker = Object.entries(keychain).find(([k]) => k.includes('keychain_device_only'));
      expect(marker?.[1].accessible).toBe(DEVICE_ONLY);
    });

    it('retries on the next launch when a re-save fails, and never throws', async () => {
      seedLegacyBuild('pin_data', 'pin-json', 'both');
      SecureStore.setItemAsync.mockRejectedValueOnce(new Error('errSecInteractionNotAllowed'));
      const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});

      await expect(migrateKeychainAccessibility()).resolves.toBeUndefined();
      expect(Object.keys(keychain).some((k) => k.includes('keychain_device_only'))).toBe(false);
      // The value survives the failed attempt.
      expect(await loadPinData()).toBe('pin-json');

      await migrateKeychainAccessibility();
      expect(shared('pin_data')).toEqual({ value: 'pin-json', accessible: DEVICE_ONLY });
      expect(legacy('pin_data')).toEqual({ value: 'pin-json', accessible: DEVICE_ONLY });
      warn.mockRestore();
    });

    it('retries on the next launch when a keychain read fails (device locked)', async () => {
      seedLegacyBuild('pin_data', 'pin-json', 'both');
      SecureStore.getItemAsync
        .mockResolvedValueOnce(null) // completion marker
        .mockRejectedValueOnce(new Error('errSecInteractionNotAllowed'));
      const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});

      await expect(migrateKeychainAccessibility()).resolves.toBeUndefined();
      expect(shared('pin_data')?.accessible).toBe(MIGRATABLE);
      expect(Object.keys(keychain).some((k) => k.includes('keychain_device_only'))).toBe(false);

      await migrateKeychainAccessibility();
      expect(shared('pin_data')?.accessible).toBe(DEVICE_ONLY);
      warn.mockRestore();
    });

    it('re-saves the quick-unlock flags as device-only so a restored phone offers quick unlock again', async () => {
      seedLegacyBuild('quick_unlock_prompt_shown', 'true', 'legacy');
      seedLegacyBuild('biometric_enabled', 'true', 'legacy');

      await migrateKeychainAccessibility();

      expect(legacy('quick_unlock_prompt_shown')).toEqual({
        value: 'true',
        accessible: DEVICE_ONLY,
      });
      expect(legacy('biometric_enabled')).toEqual({ value: 'true', accessible: DEVICE_ONLY });
    });

    it('is a no-op on Android, where keychainAccessible does not exist', async () => {
      const os = jest.replaceProperty(Platform, 'OS', 'android');
      try {
        await migrateKeychainAccessibility();
        expect(SecureStore.getItemAsync).not.toHaveBeenCalled();
        expect(SecureStore.setItemAsync).not.toHaveBeenCalled();
      } finally {
        os.restore();
      }
    });
  });

  describe('quick-unlock flags', () => {
    // pin_data and biometric_dek are device-only, so they never reach a new
    // phone through a backup or Quick Start. The flags that describe them
    // must not either, or the restored app thinks quick unlock was already
    // offered (quick_unlock_prompt_shown) or is still on (biometric_enabled).
    it('writes quick_unlock_prompt_shown as device-only', async () => {
      await setQuickUnlockPromptShown(true);
      expect(legacy('quick_unlock_prompt_shown')).toEqual({
        value: 'true',
        accessible: DEVICE_ONLY,
      });
      expect(await isQuickUnlockPromptShown()).toBe(true);
    });

    it('writes biometric_enabled as device-only', async () => {
      await setBiometricEnabledFlag(true);
      expect(legacy('biometric_enabled')).toEqual({ value: 'true', accessible: DEVICE_ONLY });
      expect(await isBiometricEnabled()).toBe(true);
    });
  });

  describe('PIN lockout in the AutoFill extension', () => {
    // The extension deletes pin_data and pin_attempts after too many wrong
    // PINs, but only in the shared group: it is not entitled to the main
    // app's bundle-ID group, where pre-shared-group builds left a legacy
    // copy. The main app must not copy that legacy copy forward again.
    const extensionLockout = () => {
      delete keychain[`${TEST_ACCESS_GROUP}::pin_data`];
      delete keychain[`${TEST_ACCESS_GROUP}::pin_attempts`];
    };

    it('does not resurrect pin_data from the legacy group after the extension deleted it', async () => {
      seedLegacyBuild('pin_data', 'pin-json', 'both');
      seedLegacyBuild('pin_attempts', '1', 'both');
      // First launch of this build sees the shared copy.
      await migrateKeychainAccessibility();
      expect(await loadPinData()).toBe('pin-json');

      extensionLockout();

      expect(await loadPinData()).toBeNull();
      // Every copy is gone, so the attempt counter cannot come back either.
      expect(legacy('pin_data')).toBeUndefined();
      expect(legacy('pin_attempts')).toBeUndefined();
      expect(await loadPinAttempts()).toBeNull();
      // And it stays gone on the next launch.
      expect(await loadPinData()).toBeNull();
    });

    it('does not resurrect a PIN that was copied forward from the legacy group', async () => {
      seedLegacyBuild('pin_data', 'legacy-pin', 'legacy');
      expect(await loadPinData()).toBe('legacy-pin');

      extensionLockout();

      expect(await loadPinData()).toBeNull();
      expect(legacy('pin_data')).toBeUndefined();
    });

    it('does not resurrect a PIN set on this build', async () => {
      await savePinData('new-pin');
      await savePinAttempts(5);
      expect(await loadPinData()).toBe('new-pin');

      extensionLockout();

      expect(await loadPinData()).toBeNull();
      expect(await loadPinAttempts()).toBeNull();
    });

    it('still copies forward a legacy PIN that never reached the shared group', async () => {
      seedLegacyBuild('pin_data', 'legacy-pin', 'legacy');
      SecureStore.setItemAsync.mockRejectedValueOnce(new Error('copy-forward failed'));
      const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});

      // The copy-forward failed, so the shared group never held the PIN:
      // the legacy copy is the only one and must keep working.
      expect(await loadPinData()).toBe('legacy-pin');
      expect(await loadPinData()).toBe('legacy-pin');
      expect(shared('pin_data')).toEqual({ value: 'legacy-pin', accessible: DEVICE_ONLY });
      warn.mockRestore();
    });

    it('lets the user set a new PIN after a lockout', async () => {
      await savePinData('old-pin');
      expect(await loadPinData()).toBe('old-pin');
      extensionLockout();
      expect(await loadPinData()).toBeNull();

      await savePinData('new-pin');
      expect(await loadPinData()).toBe('new-pin');
    });
  });
});
