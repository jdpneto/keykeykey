import React from 'react';
import { renderHook, act, waitFor } from '@testing-library/react-native';
import { NativeModules, Platform } from 'react-native';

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

// Mock @keykeykey/core/pin
jest.mock('@keykeykey/core/pin', () => ({
  setupPin: jest.fn(),
  unwrapDekWithPin: jest.fn(),
  MAX_PIN_ATTEMPTS: 5,
}));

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

describe('VaultProvider', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockStoreState.status = 'locked';
    mockStoreState.items = [];
    mockStoreState.header = null;
  });

  it('starts in loading status', async () => {
    const { result } = await renderHook(() => useVault(), { wrapper });
    expect(result.current.status).toBe('loading');
  });

  it('transitions to needs_setup when no vault exists', async () => {
    mockStorage.isVaultSetupComplete.mockResolvedValue(false);

    const { result } = await renderHook(() => useVault(), { wrapper });
    await act(async () => {
      await result.current.initialize();
    });

    expect(result.current.status).toBe('needs_setup');
  });

  it('transitions to locked when vault exists', async () => {
    mockStorage.isVaultSetupComplete.mockResolvedValue(true);
    mockStorage.loadVaultHeader.mockResolvedValue('AQID');

    const { result } = await renderHook(() => useVault(), { wrapper });
    await act(async () => {
      await result.current.initialize();
    });

    expect(result.current.status).toBe('locked');
    expect(mockStoreState.loadHeader).toHaveBeenCalled();
  });

  it('migrates iOS keychain items to device-only before reading PIN state (audit L3)', async () => {
    mockStorage.isVaultSetupComplete.mockResolvedValue(true);
    mockStorage.loadVaultHeader.mockResolvedValue('AQID');

    const { result } = await renderHook(() => useVault(), { wrapper });
    await act(async () => {
      await result.current.initialize();
    });

    expect(mockStorage.migrateKeychainAccessibility).toHaveBeenCalledTimes(1);
    expect(mockStorage.migrateKeychainAccessibility.mock.invocationCallOrder[0]).toBeLessThan(
      mockStorage.loadPinData.mock.invocationCallOrder[0],
    );
  });

  it('transitions to needs_setup when header is missing despite flag', async () => {
    mockStorage.isVaultSetupComplete.mockResolvedValue(true);
    mockStorage.loadVaultHeader.mockResolvedValue(null);

    const { result } = await renderHook(() => useVault(), { wrapper });
    await act(async () => {
      await result.current.initialize();
    });

    expect(result.current.status).toBe('needs_setup');
  });

  it('sets up a new vault and returns recovery key', async () => {
    mockStorage.saveVaultHeader.mockResolvedValue(undefined);
    mockStorage.setVaultSetupComplete.mockResolvedValue(undefined);

    const { result } = await renderHook(() => useVault(), { wrapper });

    let recoveryKey: string = '';
    await act(async () => {
      recoveryKey = await result.current.setupVault('MyStr0ngP@ss');
    });

    expect(recoveryKey).toBe('AAAAA-BBBBB-CCCCC-DDDDD-EEEEE-F');
    expect(result.current.status).toBe('unlocked');
    expect(result.current.recoveryKey).toBe(recoveryKey);
    expect(mockStorage.saveVaultHeader).toHaveBeenCalled();
    expect(mockStorage.setVaultSetupComplete).toHaveBeenCalledWith(true);
  });

  it('unlocks the vault with master password', async () => {
    mockStorage.loadAllEncryptedItems.mockResolvedValue([]);

    const { result } = await renderHook(() => useVault(), { wrapper });
    await act(async () => {
      await result.current.unlock('password123');
    });

    expect(result.current.status).toBe('unlocked');
    expect(mockStoreState.unlock).toHaveBeenCalledWith('password123', []);
  });

  it('locks the vault and clears items', async () => {
    const { result } = await renderHook(() => useVault(), { wrapper });

    await act(async () => {
      result.current.lock();
    });

    expect(result.current.status).toBe('locked');
    expect(result.current.items).toEqual([]);
    expect(mockStoreState.lock).toHaveBeenCalled();
  });

  it('adds an item and persists to storage', async () => {
    mockStoreState.items = [
      {
        id: 'test-uuid',
        type: 'credential',
        name: 'Test',
        username: 'user',
        password: 'pass',
        tags: [],
        favorite: false,
        createdAt: '2024-01-01T00:00:00Z',
        updatedAt: '2024-01-01T00:00:00Z',
      },
    ];

    const { result } = await renderHook(() => useVault(), { wrapper });

    let id = '';
    await act(async () => {
      id = await result.current.addItem({
        type: 'credential',
        name: 'Test',
        username: 'user',
        password: 'pass',
        tags: [],
        favorite: false,
        passwordHistory: [],
      });
    });

    expect(id).toBe('test-uuid');
    expect(mockStorage.saveEncryptedItem).toHaveBeenCalled();
  });

  it('removes an item and deletes from storage', async () => {
    const { result } = await renderHook(() => useVault(), { wrapper });

    await act(async () => {
      await result.current.removeItem('test-uuid');
    });

    expect(mockStoreState.deleteItem).toHaveBeenCalledWith('test-uuid');
    expect(mockStorage.deleteEncryptedItem).toHaveBeenCalledWith('test-uuid');
  });

  it('throws when useVault is used outside VaultProvider', async () => {
    await expect(renderHook(() => useVault())).rejects.toThrow(
      'useVault must be used within VaultProvider',
    );
  });

  describe('biometric state', () => {
    it('exposes biometricAvailable (hardware) and biometricEnabled (user opt-in) separately', async () => {
      mockStorage.isVaultSetupComplete.mockResolvedValue(true);
      mockStorage.loadVaultHeader.mockResolvedValue('AQID');
      mockStorage.isBiometricEnabled.mockResolvedValue(false);
      const adapter = jest.requireMock('../../lib/biometric-adapter') as {
        createMobileBiometricAdapter: jest.Mock;
      };
      adapter.createMobileBiometricAdapter.mockImplementationOnce(() => ({
        isAvailable: jest.fn().mockResolvedValue(true),
        saveDEK: jest.fn().mockResolvedValue(undefined),
        loadDEK: jest.fn(),
        clearDEK: jest.fn().mockResolvedValue(undefined),
      }));

      const { result } = await renderHook(() => useVault(), { wrapper });
      await act(async () => {
        await result.current.initialize();
      });

      expect(result.current.biometricAvailable).toBe(true);
      expect(result.current.biometricEnabled).toBe(false);
    });

    it('enableBiometric flips biometricEnabled=true without touching biometricAvailable', async () => {
      mockStorage.isVaultSetupComplete.mockResolvedValue(true);
      mockStorage.loadVaultHeader.mockResolvedValue('AQID');
      mockStorage.isBiometricEnabled.mockResolvedValue(false);
      const adapter = jest.requireMock('../../lib/biometric-adapter') as {
        createMobileBiometricAdapter: jest.Mock;
      };
      adapter.createMobileBiometricAdapter.mockImplementationOnce(() => ({
        isAvailable: jest.fn().mockResolvedValue(true),
        saveDEK: jest.fn().mockResolvedValue(undefined),
        loadDEK: jest.fn(),
        clearDEK: jest.fn().mockResolvedValue(undefined),
      }));

      const { result } = await renderHook(() => useVault(), { wrapper });
      await act(async () => {
        await result.current.initialize();
      });
      await act(async () => {
        await result.current.setupVault('password');
      });
      await act(async () => {
        await result.current.enableBiometric();
      });

      expect(result.current.biometricAvailable).toBe(true);
      expect(result.current.biometricEnabled).toBe(true);
      expect(mockStorage.setBiometricEnabledFlag).toHaveBeenCalledWith(true);
    });

    it('disableBiometric clears the flag and keeps biometricAvailable unchanged', async () => {
      mockStorage.isVaultSetupComplete.mockResolvedValue(true);
      mockStorage.loadVaultHeader.mockResolvedValue('AQID');
      mockStorage.isBiometricEnabled.mockResolvedValue(true);
      const adapter = jest.requireMock('../../lib/biometric-adapter') as {
        createMobileBiometricAdapter: jest.Mock;
      };
      adapter.createMobileBiometricAdapter.mockImplementationOnce(() => ({
        isAvailable: jest.fn().mockResolvedValue(true),
        saveDEK: jest.fn(),
        loadDEK: jest.fn(),
        clearDEK: jest.fn().mockResolvedValue(undefined),
      }));

      const { result } = await renderHook(() => useVault(), { wrapper });
      await act(async () => {
        await result.current.initialize();
      });
      expect(result.current.biometricEnabled).toBe(true);

      await act(async () => {
        await result.current.disableBiometric();
      });

      expect(result.current.biometricAvailable).toBe(true);
      expect(result.current.biometricEnabled).toBe(false);
      expect(mockStorage.setBiometricEnabledFlag).toHaveBeenLastCalledWith(false);
    });

    it('clears the biometric enabled flag when the stored biometric DEK is invalidated', async () => {
      mockStorage.isVaultSetupComplete.mockResolvedValue(true);
      mockStorage.loadVaultHeader.mockResolvedValue('AQID');
      mockStorage.isBiometricEnabled.mockResolvedValue(true);
      const adapterInstance = {
        isAvailable: jest.fn().mockResolvedValue(true),
        saveDEK: jest.fn().mockResolvedValue(undefined),
        loadDEK: jest.fn().mockResolvedValue({ status: 'invalidated' }),
        clearDEK: jest.fn().mockResolvedValue(undefined),
      };
      const adapter = jest.requireMock('../../lib/biometric-adapter') as {
        createMobileBiometricAdapter: jest.Mock;
      };
      adapter.createMobileBiometricAdapter.mockImplementationOnce(() => adapterInstance);

      const { result } = await renderHook(() => useVault(), { wrapper });
      await act(async () => {
        await result.current.initialize();
      });
      expect(result.current.biometricEnabled).toBe(true);

      let biometricResult;
      await act(async () => {
        biometricResult = await result.current.unlockWithBiometric();
      });

      expect(biometricResult).toEqual({ status: 'invalidated' });
      expect(adapterInstance.clearDEK).toHaveBeenCalled();
      expect(mockStorage.setBiometricEnabledFlag).toHaveBeenCalledWith(false);
      expect(result.current.biometricEnabled).toBe(false);
    });
  });

  describe('resetVault', () => {
    it('should reset store, clear storage, and set status to needs_setup', async () => {
      mockStorage.saveVaultHeader.mockResolvedValue(undefined);
      mockStorage.setVaultSetupComplete.mockResolvedValue(undefined);
      mockStorage.deleteVaultHeader.mockResolvedValue(undefined);
      mockStorage.deleteAllEncryptedItems.mockResolvedValue(undefined);
      mockStorage.deleteBiometricDEK.mockResolvedValue(undefined);
      mockStorage.deletePinData.mockResolvedValue(undefined);
      mockStorage.deletePinAttempts.mockResolvedValue(undefined);

      const { result } = await renderHook(() => useVault(), { wrapper });

      // Setup vault first
      await act(async () => {
        await result.current.setupVault('password');
      });

      expect(result.current.status).toBe('unlocked');

      // Then reset
      await act(async () => {
        await result.current.resetVault();
      });

      expect(result.current.status).toBe('needs_setup');
      expect(result.current.items).toEqual([]);
      expect(mockStorage.deleteVaultHeader).toHaveBeenCalled();
      expect(mockStorage.deleteAllEncryptedItems).toHaveBeenCalled();
      expect(mockStorage.setVaultSetupComplete).toHaveBeenCalledWith(false);
    });

    it('clears stale vault mismatch state', async () => {
      let callbacks:
        | {
            onMismatch: (info: {
              localVaultId: string;
              remoteVaultId: string;
              canRestore: boolean;
            }) => void;
          }
        | undefined;
      const { SyncLifecycle } = jest.requireMock('@keykeykey/core/sync') as {
        SyncLifecycle: jest.Mock;
      };
      SyncLifecycle.mockImplementationOnce(
        (options: { callbacks: NonNullable<typeof callbacks> }) => {
          callbacks = options.callbacks;
          return {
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
          };
        },
      );

      const { result } = await renderHook(() => useVault(), { wrapper });

      await act(async () => {
        await result.current.setupVault('password');
        await result.current.saveSyncConfig({ provider: 'none' });
      });

      await act(() => {
        callbacks?.onMismatch({
          localVaultId: 'local',
          remoteVaultId: 'remote',
          canRestore: true,
        });
      });
      expect(result.current.vaultMismatchInfo).not.toBeNull();

      await act(async () => {
        await result.current.resetVault();
      });

      expect(result.current.vaultMismatchInfo).toBeNull();
    });
  });

  describe('pending autofill links (Android)', () => {
    const autofillModule = {
      consumePendingLinks: jest.fn(),
      clearPendingLinks: jest.fn(),
      clearDEKCache: jest.fn(),
    };
    let platformOS: ReturnType<typeof jest.replaceProperty>;

    beforeEach(() => {
      platformOS = jest.replaceProperty(Platform, 'OS', 'android');
      (NativeModules as Record<string, unknown>).AutofillSaveData = autofillModule;
      autofillModule.consumePendingLinks.mockReset().mockResolvedValue([]);
      autofillModule.clearPendingLinks.mockReset().mockResolvedValue(null);
      mockStorage.loadAllEncryptedItems.mockResolvedValue([]);
    });

    afterEach(() => {
      platformOS.restore();
      delete (NativeModules as Record<string, unknown>).AutofillSaveData;
    });

    it('applies an app link to the credential and clears the native store after unlock', async () => {
      mockStoreState.items = [
        {
          id: 'item-1',
          type: 'credential',
          name: 'Spotify',
          username: 'u',
          password: 'p',
          appIdentifiers: ['com.other.app'],
        },
      ];
      autofillModule.consumePendingLinks.mockResolvedValue([
        { itemId: 'item-1', appIdentifier: 'com.spotify.music' },
      ]);

      const { result } = await renderHook(() => useVault(), { wrapper });
      await act(async () => {
        await result.current.unlock('password123');
      });

      await waitFor(() => {
        expect(mockStoreState.updateItem).toHaveBeenCalledWith('item-1', {
          appIdentifiers: ['com.other.app', 'com.spotify.music'],
        });
      });
      expect(autofillModule.clearPendingLinks).toHaveBeenCalled();
    });

    it('fills an empty url for web links but never overwrites an existing one', async () => {
      mockStoreState.items = [
        { id: 'item-1', type: 'credential', name: 'A', username: 'u', password: 'p' },
        {
          id: 'item-2',
          type: 'credential',
          name: 'B',
          username: 'u',
          password: 'p',
          url: 'https://b.example',
        },
      ];
      autofillModule.consumePendingLinks.mockResolvedValue([
        { itemId: 'item-1', webDomain: 'login.example.com' },
        { itemId: 'item-2', webDomain: 'login.example.com' },
      ]);

      const { result } = await renderHook(() => useVault(), { wrapper });
      await act(async () => {
        await result.current.unlock('password123');
      });

      await waitFor(() => {
        expect(autofillModule.clearPendingLinks).toHaveBeenCalled();
      });
      expect(mockStoreState.updateItem).toHaveBeenCalledWith('item-1', {
        url: 'https://login.example.com',
      });
      expect(mockStoreState.updateItem).not.toHaveBeenCalledWith('item-2', expect.anything());
    });

    it('skips links whose item is gone and still clears the store', async () => {
      mockStoreState.items = [];
      autofillModule.consumePendingLinks.mockResolvedValue([
        { itemId: 'ghost', appIdentifier: 'com.spotify.music' },
      ]);

      const { result } = await renderHook(() => useVault(), { wrapper });
      await act(async () => {
        await result.current.unlock('password123');
      });

      await waitFor(() => {
        expect(autofillModule.clearPendingLinks).toHaveBeenCalled();
      });
      expect(mockStoreState.updateItem).not.toHaveBeenCalled();
    });

    it('does nothing on iOS', async () => {
      platformOS.restore();
      platformOS = jest.replaceProperty(Platform, 'OS', 'ios');

      const { result } = await renderHook(() => useVault(), { wrapper });
      await act(async () => {
        await result.current.unlock('password123');
      });

      expect(autofillModule.consumePendingLinks).not.toHaveBeenCalled();
    });
  });
});
