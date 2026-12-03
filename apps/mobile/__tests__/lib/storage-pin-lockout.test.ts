import {
  loadPinData,
  loadPinAttempts,
  savePinData,
  migrateKeychainAccessibility,
} from '../../lib/storage';

// The AutoFill extension enforces the PIN lockout by deleting `pin_data` and
// `pin_attempts` in the shared keychain group only; it cannot see the legacy
// copy that pre-shared-group builds left in the app's own group. Once the app
// has seen `pin_data` in the shared group (the `pin_data_in_shared_group`
// marker), no code path may copy that legacy copy forward again, or a locked-
// out PIN comes back with a fresh set of guesses.

const TEST_ACCESS_GROUP = 'TESTTEAM.com.keykeykey.shared';
jest.mock('../../modules/app-group-path', () => ({
  getAppGroupContainerPath: jest.fn(() => null),
  getKeychainAccessGroup: jest.fn(() => TEST_ACCESS_GROUP),
  saveBiometricDEKNative: jest.fn(async () => false),
  loadBiometricDEKNative: jest.fn(async () => null),
  deleteBiometricDEKNative: jest.fn(async () => true),
  runKeychainDiagnostic: jest.fn(() => ''),
}));

type Options = { accessGroup?: string; keychainAccessible?: string };
const mockKeychain: Record<string, string> = {};
// Keys whose shared-group read should throw, to simulate a transient
// keychain failure (e.g. errSecInteractionNotAllowed).
const mockFailingSharedReads = new Set<string>();
const mockBucket = (key: string, options?: Options) => `${options?.accessGroup ?? ''}::${key}`;

jest.mock('expo-secure-store', () => ({
  WHEN_UNLOCKED: 'WHEN_UNLOCKED',
  WHEN_UNLOCKED_THIS_DEVICE_ONLY: 'WHEN_UNLOCKED_THIS_DEVICE_ONLY',
  setItemAsync: jest.fn(async (key: string, value: string, options?: Options) => {
    mockKeychain[mockBucket(key, options)] = value;
  }),
  getItemAsync: jest.fn(async (key: string, options?: Options) => {
    if (options?.accessGroup && mockFailingSharedReads.has(key)) {
      throw new Error('errSecInteractionNotAllowed');
    }
    return mockKeychain[mockBucket(key, options)] ?? null;
  }),
  deleteItemAsync: jest.fn(async (key: string, options?: Options) => {
    delete mockKeychain[mockBucket(key, options)];
  }),
}));

jest.mock('expo-sqlite', () => ({ openDatabaseAsync: jest.fn() }));

const sharedKey = (key: string) => `${TEST_ACCESS_GROUP}::${key}`;
const legacyKey = (key: string) => `::${key}`;
const MARKER = 'pin_data_in_shared_group';

describe('storage — PIN lockout survives legacy keychain copies', () => {
  let warn: jest.SpyInstance;

  beforeEach(() => {
    Object.keys(mockKeychain).forEach((k) => delete mockKeychain[k]);
    mockFailingSharedReads.clear();
    warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  });

  afterEach(() => {
    warn.mockRestore();
  });

  // State after the AutoFill extension locked the PIN out on a migrated
  // device: marker set, shared copies gone, stale legacy copies left behind.
  const seedLockedOut = () => {
    mockKeychain[legacyKey(MARKER)] = 'true';
    mockKeychain[legacyKey('pin_data')] = 'old-pin';
    mockKeychain[legacyKey('pin_attempts')] = '5';
  };

  it('purges the legacy PIN instead of copying it forward after a lockout', async () => {
    seedLockedOut();
    expect(await loadPinData()).toBeNull();
    expect(mockKeychain[sharedKey('pin_data')]).toBeUndefined();
    expect(mockKeychain[legacyKey('pin_data')]).toBeUndefined();
  });

  it('reports no PIN, and copies nothing forward, when the shared read fails on a migrated device', async () => {
    seedLockedOut();
    mockKeychain[sharedKey('pin_data')] = 'current-pin';
    mockFailingSharedReads.add('pin_data');

    expect(await loadPinData()).toBeNull();
    // Nothing was overwritten or resurrected; the next successful read
    // returns the real shared copy.
    expect(mockKeychain[sharedKey('pin_data')]).toBe('current-pin');
    mockFailingSharedReads.clear();
    expect(await loadPinData()).toBe('current-pin');
  });

  it('still copies a legacy PIN forward on a device that was never migrated', async () => {
    mockKeychain[legacyKey('pin_data')] = 'old-pin';
    expect(await loadPinData()).toBe('old-pin');
    expect(mockKeychain[sharedKey('pin_data')]).toBe('old-pin');
    expect(mockKeychain[legacyKey(MARKER)]).toBe('true');
  });

  it('keeps the migration from resurrecting a locked-out PIN or attempt counter', async () => {
    seedLockedOut();
    await migrateKeychainAccessibility();
    expect(mockKeychain[sharedKey('pin_data')]).toBeUndefined();
    expect(mockKeychain[sharedKey('pin_attempts')]).toBeUndefined();
    expect(mockKeychain[legacyKey('pin_data')]).toBeUndefined();
    expect(mockKeychain[legacyKey('pin_attempts')]).toBeUndefined();
    expect(await loadPinData()).toBeNull();
  });

  it('reads the attempt counter from the shared group only once migrated', async () => {
    await savePinData('pin');
    expect(await loadPinData()).toBe('pin');
    mockKeychain[sharedKey('pin_attempts')] = '2';
    mockKeychain[legacyKey('pin_attempts')] = '5';
    expect(await loadPinAttempts()).toBe(2);
  });

  it('carries a legacy-only counter forward instead of resetting it while the PIN exists', async () => {
    await savePinData('pin');
    expect(await loadPinData()).toBe('pin');
    // A pre-shared-group build left 2 attempts in the app's own group only.
    mockKeychain[legacyKey('pin_attempts')] = '2';
    expect(await loadPinAttempts()).toBe(2);
    expect(mockKeychain[sharedKey('pin_attempts')]).toBe('2');
  });

  it('keeps the migration from resetting a legacy-only counter while the PIN exists', async () => {
    await savePinData('pin');
    expect(await loadPinData()).toBe('pin');
    mockKeychain[legacyKey('pin_attempts')] = '2';
    await migrateKeychainAccessibility();
    expect(mockKeychain[sharedKey('pin_attempts')]).toBe('2');
    expect(await loadPinAttempts()).toBe(2);
  });

  it('fails closed with one attempt left when the shared counter cannot be read', async () => {
    await savePinData('pin');
    expect(await loadPinData()).toBe('pin');
    mockKeychain[legacyKey('pin_attempts')] = '5';
    mockFailingSharedReads.add('pin_attempts');
    expect(await loadPinAttempts()).toBe(1);
  });
});
