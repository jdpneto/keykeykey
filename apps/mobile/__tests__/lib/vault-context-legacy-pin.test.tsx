/**
 * Existing users keep their PIN: a PIN set before new PINs needed 6 digits
 * (4 or 5 digits) must still unlock through VaultProvider.unlockWithPin.
 * Mocks mirror vault-context.test.tsx, except core/pin, which is real.
 */
import React from 'react';
import { renderHook, act, waitFor } from '@testing-library/react-native';

// AsyncStorage's native module is null under Jest — use the official
// in-memory mock so any store writes from the provider (e.g.
// `lastSynced` persistence) don't crash at import time.
jest.mock('@react-native-async-storage/async-storage', () =>
  require('@react-native-async-storage/async-storage/jest/async-storage-mock'),
);

import { VaultProvider, useVault } from '../../lib/vault-context';

// Mock storage module — use jest.fn() inline (hoisting-safe)
jest.mock('../../lib/storage', () => ({
  isVaultSetupComplete: jest.fn(),
  loadVaultHeader: jest.fn(),
  saveVaultHeader: jest.fn(),
  setVaultSetupComplete: jest.fn(),
  saveEncryptedItem: jest.fn(),
  loadAllEncryptedItems: jest.fn(),
  deleteEncryptedItem: jest.fn(),
  deleteAllEncryptedItems: jest.fn(),
  deleteVaultHeader: jest.fn(),
  deleteBiometricDEK: jest.fn(),
  loadBiometricDEKFingerprint: jest.fn().mockResolvedValue(null),
  setBiometricEnabledFlag: jest.fn().mockResolvedValue(undefined),
  isBiometricEnabled: jest.fn().mockResolvedValue(false),
  savePinData: jest.fn(),
  loadPinData: jest.fn().mockResolvedValue(null),
  deletePinData: jest.fn(),
  savePinAttempts: jest.fn(),
  loadPinAttempts: jest.fn().mockResolvedValue(null),
  deletePinAttempts: jest.fn(),
  setQuickUnlockPromptShown: jest.fn(),
  isQuickUnlockPromptShown: jest.fn().mockResolvedValue(false),
  migrateKeychainAccessibility: jest.fn().mockResolvedValue(undefined),
}));

// Import after mock declaration
const mockStorage = jest.requireMock('../../lib/storage') as {
  isVaultSetupComplete: jest.Mock;
  loadVaultHeader: jest.Mock;
  saveVaultHeader: jest.Mock;
  setVaultSetupComplete: jest.Mock;
  saveEncryptedItem: jest.Mock;
  loadAllEncryptedItems: jest.Mock;
  deleteEncryptedItem: jest.Mock;
  deleteAllEncryptedItems: jest.Mock;
  deleteVaultHeader: jest.Mock;
  deleteBiometricDEK: jest.Mock;
  loadBiometricDEKFingerprint: jest.Mock;
  setBiometricEnabledFlag: jest.Mock;
  isBiometricEnabled: jest.Mock;
  deletePinData: jest.Mock;
  deletePinAttempts: jest.Mock;
  loadPinData: jest.Mock;
  migrateKeychainAccessibility: jest.Mock;
};

// Mock @keykeykey/core/sync (SyncLifecycle)
jest.mock('@keykeykey/core/sync', () => ({
  SyncLifecycle: jest.fn().mockImplementation(() => ({
    initAfterUnlock: jest.fn().mockResolvedValue({ provider: 'none' }),
    saveConfig: jest.fn().mockResolvedValue(undefined),
    teardown: jest.fn(),
    triggerSync: jest.fn().mockResolvedValue({ lastSynced: null, error: null }),
    getStatus: jest.fn().mockReturnValue({ isSyncing: false }),
    recordTombstone: jest.fn(),
    validateMasterPassword: jest.fn().mockResolvedValue(false),
    clearMismatch: jest.fn().mockResolvedValue(undefined),
    replaceRemote: jest.fn().mockResolvedValue({ success: true }),
    replaceLocal: jest.fn().mockResolvedValue({ success: true }),
    mergeVaults: jest.fn().mockResolvedValue({ success: true }),
    restoreFromCloud: jest.fn().mockResolvedValue({ success: false }),
    config: null,
    mismatchInfo: null,
    engine: null,
  })),
}));

// @keykeykey/core/pin is NOT mocked: these tests run the real PIN unwrap.

// Mock @keykeykey/core/biometric (types only, no runtime mock needed)

// Mock sync module
jest.mock('../../lib/sync', () => ({
  createMobilePlatformStorage: jest.fn(() => ({
    loadSyncConfigFile: jest.fn().mockResolvedValue(null),
    saveSyncConfigFile: jest.fn().mockResolvedValue(undefined),
    deleteSyncConfigFile: jest.fn().mockResolvedValue(undefined),
    saveEncryptedItem: jest.fn().mockResolvedValue(undefined),
    loadAllEncryptedItems: jest.fn().mockResolvedValue([]),
    deleteAllItems: jest.fn().mockResolvedValue(undefined),
    saveVaultHeader: jest.fn().mockResolvedValue(undefined),
    loadVaultHeader: jest.fn().mockResolvedValue(null),
    setVaultSetupComplete: jest.fn().mockResolvedValue(undefined),
  })),
  clearSyncConfigData: jest.fn().mockResolvedValue(undefined),
}));

// Mock useAutoLockSetting hook
jest.mock('../../lib/use-auto-lock-setting', () => ({
  useAutoLockSetting: () => ({
    autoLockMinutes: 5,
    setAutoLockMinutes: jest.fn().mockResolvedValue(undefined),
    loading: false,
  }),
}));

// Mock biometric adapter
jest.mock('../../lib/biometric-adapter', () => ({
  createMobileBiometricAdapter: jest.fn(() => ({
    isAvailable: jest.fn().mockResolvedValue(false),
    saveDEK: jest.fn(),
    loadDEK: jest.fn(),
    clearDEK: jest.fn(),
  })),
}));

// Mock @keykeykey/core
const mockDEK = new Uint8Array(32).fill(42);
const mockWrappedDEK = new Uint8Array(72).fill(1);
const mockSalt = new Uint8Array(16).fill(2);
const mockHeader = {
  version: 1,
  masterSalt: mockSalt,
  recoverySalt: mockSalt,
  argon2Params: { t: 2, m: 19456, p: 1, dkLen: 32 },
  masterWrappedDEK: mockWrappedDEK,
  recoveryWrappedDEK: mockWrappedDEK,
};

// Hand-rolled stand-in for the core vault store's state: the fields the
// provider reads, plus jest.fn() actions the tests assert on.
interface MockStoreState {
  status: string;
  items: unknown[];
  header: typeof mockHeader | null;
  [action: string]: unknown;
}

const mockStoreState: MockStoreState = {
  status: 'locked',
  items: [],
  header: null,
  loadHeader: jest.fn(),
  unlock: jest.fn(),
  lock: jest.fn(() => {
    mockStoreState.status = 'locked';
    mockStoreState.items = [];
  }),
  addItem: jest.fn(() => 'test-uuid'),
  updateItem: jest.fn(),
  deleteItem: jest.fn(),
  search: jest.fn(() => []),
  encryptItem: jest.fn(() => new Uint8Array([1, 2, 3])),
  getDEK: jest.fn(() => mockDEK),
  unlockWithDEK: jest.fn(() => {
    mockStoreState.status = 'unlocked';
  }),
  resetVault: jest.fn(() => {
    mockStoreState.status = 'locked';
    mockStoreState.items = [];
    mockStoreState.header = null;
  }),
};

jest.mock('@keykeykey/core', () => ({
  createVaultStore: jest.fn(() => ({
    getState: () => mockStoreState,
    setState: jest.fn(),
    subscribe: jest.fn(() => jest.fn()),
  })),
  createVaultHeader: jest.fn(() => ({
    header: mockHeader,
    dek: mockDEK,
  })),
  serializeVaultHeader: jest.fn(() => new Uint8Array([1, 2, 3])),
  deserializeVaultHeader: jest.fn(() => mockHeader),
  generateRecoveryKey: jest.fn(() => ({
    raw: new Uint8Array(16).fill(3),
    formatted: 'AAAAA-BBBBB-CCCCC-DDDDD-EEEEE-F',
  })),
  ARGON2_PRESETS: {
    mobile: { t: 2, m: 19456, p: 1, dkLen: 32 },
  },
}));

function wrapper({ children }: { children: React.ReactNode }) {
  return <VaultProvider>{children}</VaultProvider>;
}

// Wrapped exactly like setupPin does (Argon2id pin preset + XChaCha20-Poly1305),
// but without setupPin's new-PIN length rule.
async function legacyPinBlob(pin: string, dek: Uint8Array): Promise<string> {
  const { deriveKEK, encrypt, ARGON2_PRESETS, SALT_SIZE } = jest.requireActual(
    '@keykeykey/core/crypto',
  ) as typeof import('@keykeykey/core/crypto');
  const { toBase64 } = jest.requireActual(
    '@keykeykey/core/utils',
  ) as typeof import('@keykeykey/core/utils');
  const salt = crypto.getRandomValues(new Uint8Array(SALT_SIZE));
  const kek = await deriveKEK(pin, salt, ARGON2_PRESETS.pin);
  return JSON.stringify({ wrappedDEK: toBase64(encrypt(dek, kek)), salt: toBase64(salt) });
}

describe('VaultProvider.unlockWithPin with a legacy short PIN', () => {
  const legacyDek = new Uint8Array(32).fill(9);

  beforeEach(() => {
    jest.clearAllMocks();
    mockStoreState.status = 'locked';
    mockStoreState.items = [];
    mockStoreState.header = null;
    mockStorage.loadAllEncryptedItems.mockResolvedValue([]);
  });

  it.each(['4829', '48291'])(
    'a stored %s PIN still unlocks',
    async (pin) => {
      mockStorage.loadPinData.mockResolvedValue(await legacyPinBlob(pin, legacyDek));
      const { result } = await renderHook(() => useVault(), { wrapper });

      let outcome: { success: boolean; attemptsRemaining: number | null } | undefined;
      await act(async () => {
        outcome = await result.current.unlockWithPin(pin);
      });

      expect(outcome).toEqual({ success: true, attemptsRemaining: 5 });
      expect(mockStoreState.unlockWithDEK).toHaveBeenCalledWith(legacyDek, []);
      await waitFor(() => expect(result.current.status).toBe('unlocked'));
    },
    60_000,
  );

  it('a wrong guess at a stored 4-digit PIN uses up an attempt', async () => {
    mockStorage.loadPinData.mockResolvedValue(await legacyPinBlob('4829', legacyDek));
    const { result } = await renderHook(() => useVault(), { wrapper });

    let outcome: { success: boolean; attemptsRemaining: number | null } | undefined;
    await act(async () => {
      outcome = await result.current.unlockWithPin('4830');
    });

    expect(outcome).toEqual({ success: false, attemptsRemaining: 4 });
    expect(mockStoreState.unlockWithDEK).not.toHaveBeenCalled();
  }, 60_000);
});
