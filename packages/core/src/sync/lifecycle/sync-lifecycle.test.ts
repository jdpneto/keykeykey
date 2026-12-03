import { describe, it, expect, vi, beforeEach } from 'vitest';
import { SyncLifecycle } from './sync-lifecycle.js';
import type { PlatformStorage, SyncLifecycleCallbacks } from './sync-lifecycle.js';
import type { SyncableStore } from '../core/sync-engine.js';
import type { SyncConfig } from '../config/schema.js';
import { DEFAULT_SYNC_CONFIG } from '../config/schema.js';
import { encryptSyncConfig } from '../config/encryption.js';
import { randomBytes } from '@noble/hashes/utils.js';
import { createVaultHeader, serializeVaultHeader } from '../../crypto/vault-header.js';
import type { VaultHeader, CreateVaultResult } from '../../crypto/vault-header.js';
import { encrypt } from '../../crypto/encryption.js';
import type { VaultItem } from '../../models/vault-item.js';
import { MemoryAdapter } from '../adapters/memory-adapter.js';
import { encryptVaultBlob, decryptVaultBlob, readPreambleFromBlob } from '../blob/vault-blob.js';
import { generateSyncSalt, deriveMEK } from '../blob/mek.js';
import type { SyncManifest } from '../core/types.js';
import type { RestoreProgressEvent } from './restore.js';
import { hashEncryptedItem } from '../core/item-hash.js';

// Fast params for the local test vault — its header is never deserialized here.
const LOCAL_PARAMS = { t: 1, m: 8192, p: 1, dkLen: 32 };
// Remote blobs go through restore, which validates the preamble and header
// params, so they use the shipped preset (= the Argon2 floor). Argon2 at that
// cost is slow in pure JS, so one remote vault and one MEK are shared by all tests.
const REMOTE_PARAMS = { t: 2, m: 19_456, p: 1, dkLen: 32 };
const TEST_PASSWORD = 'test-password-123';

let remoteVault: Promise<CreateVaultResult> | null = null;
function sharedRemoteVault(): Promise<CreateVaultResult> {
  remoteVault ??= createVaultHeader(TEST_PASSWORD, randomBytes(16), REMOTE_PARAMS);
  return remoteVault;
}

let remoteMek: Promise<{ salt: Uint8Array; mek: Uint8Array }> | null = null;
function sharedRemoteMek(): Promise<{ salt: Uint8Array; mek: Uint8Array }> {
  remoteMek ??= (async () => {
    const salt = generateSyncSalt();
    return { salt, mek: await deriveMEK(TEST_PASSWORD, salt, REMOTE_PARAMS) };
  })();
  return remoteMek;
}

function createMockStorage(): PlatformStorage {
  const files = new Map<string, Uint8Array>();
  let headerB64: string | null = null;

  return {
    loadSyncConfigFile: vi.fn(async () => files.get('sync-config') ?? null),
    saveSyncConfigFile: vi.fn(async (data: Uint8Array) => {
      files.set('sync-config', data);
    }),
    deleteSyncConfigFile: vi.fn(async () => {
      files.delete('sync-config');
    }),
    saveEncryptedItem: vi.fn(async () => {}),
    loadAllEncryptedItems: vi.fn(async () => []),
    deleteAllItems: vi.fn(async () => {}),
    saveVaultHeader: vi.fn(async (b64: string) => {
      headerB64 = b64;
    }),
    loadVaultHeader: vi.fn(async () => headerB64),
    setVaultSetupComplete: vi.fn(async () => {}),
    setSyncUrlPrefix: vi.fn(async () => {}),
  };
}

function createMockCallbacks(): SyncLifecycleCallbacks {
  return {
    onConfigChanged: vi.fn(),
    onMismatch: vi.fn(),
    onMismatchCleared: vi.fn(),
    onItemsChanged: vi.fn(),
  };
}

async function createTestVaultStore(): Promise<{
  store: SyncableStore & {
    getState: () => {
      status: string;
      items: VaultItem[];
      header: VaultHeader;
      encryptItem: (item: VaultItem) => Uint8Array;
      getDEK: () => Uint8Array;
    };
  };
  header: VaultHeader;
  dek: Uint8Array;
}> {
  const recoveryKey = randomBytes(32);
  const { header, dek } = await createVaultHeader(TEST_PASSWORD, recoveryKey, LOCAL_PARAMS);
  const items: VaultItem[] = [];

  const store = {
    getState: () => ({
      status: 'unlocked' as const,
      items,
      header,
      encryptItem: (item: VaultItem) => {
        return encrypt(new TextEncoder().encode(JSON.stringify(item)), dek);
      },
      getDEK: () => dek,
    }),
    setState: (partial: Partial<{ items: VaultItem[] }>) => {
      if (partial.items) {
        items.length = 0;
        items.push(...partial.items);
      }
    },
    getVaultId: () => header.vaultId,
    subscribe: () => () => {},
  } as SyncableStore & {
    getState: () => {
      status: string;
      items: VaultItem[];
      header: VaultHeader;
      encryptItem: (item: VaultItem) => Uint8Array;
      getDEK: () => Uint8Array;
    };
  };

  return { store, header, dek };
}

describe('SyncLifecycle', () => {
  let storage: PlatformStorage;
  let callbacks: SyncLifecycleCallbacks;

  beforeEach(() => {
    storage = createMockStorage();
    callbacks = createMockCallbacks();
  });

  describe('initAfterUnlock', () => {
    it('should return DEFAULT_SYNC_CONFIG when no config file exists', async () => {
      const { store, header } = await createTestVaultStore();
      const lifecycle = new SyncLifecycle({
        store,
        storage,
        platformCallbacks: {},
        callbacks,
        getHeader: () => header,
      });

      const config = await lifecycle.initAfterUnlock();

      expect(config).toEqual(DEFAULT_SYNC_CONFIG);
      expect(callbacks.onConfigChanged).toHaveBeenCalledWith(DEFAULT_SYNC_CONFIG);
      expect(lifecycle.engine).toBeNull();
    });

    it('should load and decrypt saved config', async () => {
      const { store, dek, header } = await createTestVaultStore();
      const savedConfig: SyncConfig = { provider: 'none' };
      const encrypted = encryptSyncConfig(savedConfig, dek);
      await storage.saveSyncConfigFile(encrypted);

      const lifecycle = new SyncLifecycle({
        store,
        storage,
        platformCallbacks: {},
        callbacks,
        getHeader: () => header,
      });

      const config = await lifecycle.initAfterUnlock();

      expect(config).toEqual(savedConfig);
      expect(callbacks.onConfigChanged).toHaveBeenCalledWith(savedConfig);
    });

    it('should return DEFAULT_SYNC_CONFIG on corrupted config', async () => {
      const { store, header } = await createTestVaultStore();
      await storage.saveSyncConfigFile(new Uint8Array([1, 2, 3]));

      const lifecycle = new SyncLifecycle({
        store,
        storage,
        platformCallbacks: {},
        callbacks,
        getHeader: () => header,
      });

      const config = await lifecycle.initAfterUnlock();

      expect(config).toEqual(DEFAULT_SYNC_CONFIG);
    });
  });

  describe('saveConfig', () => {
    it('should persist encrypted config', async () => {
      const { store, header } = await createTestVaultStore();
      const lifecycle = new SyncLifecycle({
        store,
        storage,
        platformCallbacks: {},
        callbacks,
        getHeader: () => header,
      });
      await lifecycle.initAfterUnlock();

      const config: SyncConfig = { provider: 'none' };
      await lifecycle.saveConfig(config);

      expect(storage.saveSyncConfigFile).toHaveBeenCalled();
      expect(lifecycle.config).toEqual(config);
      expect(callbacks.onConfigChanged).toHaveBeenCalledWith(config);
    });

    it('should teardown engine when saving provider none', async () => {
      const { store, header } = await createTestVaultStore();
      const lifecycle = new SyncLifecycle({
        store,
        storage,
        platformCallbacks: {},
        callbacks,
        getHeader: () => header,
      });
      await lifecycle.initAfterUnlock();

      await lifecycle.saveConfig({ provider: 'none' });

      expect(lifecycle.engine).toBeNull();
    });
  });

  describe('teardown', () => {
    it('should null out engine and config', async () => {
      const { store, header } = await createTestVaultStore();
      const lifecycle = new SyncLifecycle({
        store,
        storage,
        platformCallbacks: {},
        callbacks,
        getHeader: () => header,
      });
      await lifecycle.initAfterUnlock();

      lifecycle.teardown();

      expect(lifecycle.engine).toBeNull();
      expect(lifecycle.config).toBeNull();
    });
  });

  describe('triggerSync', () => {
    it('should return error when no engine', async () => {
      const { store, header } = await createTestVaultStore();
      const lifecycle = new SyncLifecycle({
        store,
        storage,
        platformCallbacks: {},
        callbacks,
        getHeader: () => header,
      });

      const result = await lifecycle.triggerSync();

      expect(result.error).toBe('No sync engine');
      expect(result.lastSynced).toBeNull();
    });

    it('should return recorded mismatch info with mismatch errors', async () => {
      const { store, header } = await createTestVaultStore();
      const lifecycle = new SyncLifecycle({
        store,
        storage,
        platformCallbacks: {},
        callbacks,
        getHeader: () => header,
      });
      const mismatchInfo = {
        localVaultId: 'local-vault',
        remoteVaultId: 'remote-vault',
        canRestore: true,
        remoteItemCount: 2,
        remoteVaultHeader: null,
      };
      (lifecycle as unknown as { _mismatchInfo: typeof mismatchInfo })._mismatchInfo = mismatchInfo;

      const result = await lifecycle.triggerSync();

      expect(result.error).toBe('Remote vault mismatch — resolve it before syncing');
      expect(result.lastSynced).toBeNull();
      expect(result.mismatchInfo).toBe(mismatchInfo);
    });
  });

  describe('getStatus', () => {
    it('should return isSyncing false when no engine', async () => {
      const { store, header } = await createTestVaultStore();
      const lifecycle = new SyncLifecycle({
        store,
        storage,
        platformCallbacks: {},
        callbacks,
        getHeader: () => header,
      });

      expect(lifecycle.getStatus()).toEqual({ isSyncing: false });
    });
  });

  describe('validateMasterPassword', () => {
    it('should return true for correct password', async () => {
      const { store, header } = await createTestVaultStore();
      const lifecycle = new SyncLifecycle({
        store,
        storage,
        platformCallbacks: {},
        callbacks,
        getHeader: () => header,
      });
      await lifecycle.initAfterUnlock();

      const valid = await lifecycle.validateMasterPassword(TEST_PASSWORD);

      expect(valid).toBe(true);
    });

    it('should return false for wrong password', async () => {
      const { store, header } = await createTestVaultStore();
      const lifecycle = new SyncLifecycle({
        store,
        storage,
        platformCallbacks: {},
        callbacks,
        getHeader: () => header,
      });
      await lifecycle.initAfterUnlock();

      const valid = await lifecycle.validateMasterPassword('wrong-password');

      expect(valid).toBe(false);
    });

    it('should return false when no header available', async () => {
      const { store } = await createTestVaultStore();
      const lifecycle = new SyncLifecycle({
        store,
        storage,
        platformCallbacks: {},
        callbacks,
        getHeader: () => null,
      });

      const valid = await lifecycle.validateMasterPassword(TEST_PASSWORD);

      expect(valid).toBe(false);
    });
  });

  describe('clearMismatch', () => {
    it('should reset config to none and call callbacks', async () => {
      const { store, header } = await createTestVaultStore();
      const lifecycle = new SyncLifecycle({
        store,
        storage,
        platformCallbacks: {},
        callbacks,
        getHeader: () => header,
      });
      await lifecycle.initAfterUnlock();

      await lifecycle.clearMismatch();

      expect(lifecycle.config).toEqual({ provider: 'none' });
      expect(lifecycle.mismatchInfo).toBeNull();
      expect(callbacks.onMismatchCleared).toHaveBeenCalled();
      expect(callbacks.onConfigChanged).toHaveBeenCalledWith({ provider: 'none' });
      expect(storage.saveSyncConfigFile).toHaveBeenCalled();
    });

    it('should teardown engine on clearMismatch', async () => {
      const { store, header } = await createTestVaultStore();
      const lifecycle = new SyncLifecycle({
        store,
        storage,
        platformCallbacks: {},
        callbacks,
        getHeader: () => header,
      });
      await lifecycle.initAfterUnlock();

      await lifecycle.clearMismatch();

      expect(lifecycle.engine).toBeNull();
    });
  });

  // ---------------------------------------------------------------------------
  // mergeVaults / replaceRemote — sync must complete before methods return
  // ---------------------------------------------------------------------------
  //
  // These pin the fix for the `lastSynced`-before-upload race. The old
  // `_createEngine(withInitialSync=true)` path used `initSyncEngine` which
  // fired `engine.sync()` fire-and-forget. That meant `mergeVaults` and
  // `replaceRemote` returned `{ success: true }` before items were actually
  // on the remote — so the extension handler's `ctx.setLastSynced(...)`
  // lied whenever the popup or service worker closed mid-upload.

  async function setupMergeReplaceLifecycle(): Promise<{
    lifecycle: SyncLifecycle;
    adapter: MemoryAdapter;
    store: Awaited<ReturnType<typeof createTestVaultStore>>['store'];
    config: SyncConfig;
  }> {
    const { store, header } = await createTestVaultStore();
    const adapter = new MemoryAdapter();

    const lifecycle = new SyncLifecycle({
      store,
      storage,
      platformCallbacks: {},
      callbacks,
      getHeader: () => header,
      // `adapterFactory` short-circuits `createAdapterFromConfig` to
      // return the in-memory adapter — cleaner than vi.spyOn which can't
      // catch within-module calls from `createSyncEngineFromConfig`.
      adapterOverrides: { adapterFactory: () => adapter },
    });

    const config: SyncConfig = {
      provider: 'webdav',
      masterPassword: TEST_PASSWORD,
      webdav: { url: 'https://example.com/dav', username: 'u', password: 'p' },
    };
    await lifecycle.saveConfig(config);

    return { lifecycle, adapter, store, config };
  }

  describe('replaceRemote', () => {
    it('uploads local items before returning', { timeout: 30_000 }, async () => {
      const { lifecycle, adapter, store } = await setupMergeReplaceLifecycle();
      {
        const now = new Date().toISOString();
        const item: VaultItem = {
          id: '00000000-0000-4000-a000-000000000010',
          type: 'credential',
          name: 'Local Item',
          tags: [],
          createdAt: now,
          updatedAt: now,
          favorite: false,
          username: 'u',
          password: 'p',
          passwordHistory: [],
        };
        store.setState({ items: [item] });

        const result = await lifecycle.replaceRemote();
        expect(result.success).toBe(true);

        // Without the fix, listItems() would race and return 0 when called
        // synchronously after replaceRemote. With the fix, the initial
        // sync is awaited, so the item is already uploaded.
        const remoteItems = await adapter.listItems();
        expect(remoteItems).toEqual([item.id]);
        expect(lifecycle.engine?.isSyncing()).toBe(false);
      }
    });
  });

  describe('mergeVaults', () => {
    it('uploads merged items before returning', { timeout: 30_000 }, async () => {
      const { lifecycle, adapter, store } = await setupMergeReplaceLifecycle();
      {
        // Seed the remote with one item under the same master password, so
        // mergeVaults has something to merge rather than falling through.
        const { header: remoteHeader, dek: remoteDek } = await sharedRemoteVault();
        const remoteHeaderBytes = serializeVaultHeader(remoteHeader);
        const now = new Date().toISOString();
        const remoteItem: VaultItem = {
          id: '00000000-0000-4000-a000-000000000020',
          type: 'credential',
          name: 'Remote Item',
          tags: [],
          createdAt: now,
          updatedAt: now,
          favorite: false,
          username: 'ru',
          password: 'rp',
          passwordHistory: [],
        };
        const enc = encrypt(new TextEncoder().encode(JSON.stringify(remoteItem)), remoteDek);
        await adapter.writeItem(remoteItem.id, enc);
        const manifest: SyncManifest = {
          version: 2,
          lastModified: now,
          vaultId: remoteHeader.vaultId,
          items: {
            [remoteItem.id]: { updatedAt: now, hash: hashEncryptedItem(enc) },
          },
        };
        const { salt, mek } = await sharedRemoteMek();
        await adapter.writeVaultBlob(
          encryptVaultBlob(manifest, remoteHeaderBytes, mek, salt, REMOTE_PARAMS),
        );

        // Local has one item too.
        const localItem: VaultItem = {
          id: '00000000-0000-4000-a000-000000000021',
          type: 'credential',
          name: 'Local Item',
          tags: [],
          createdAt: now,
          updatedAt: now,
          favorite: false,
          username: 'lu',
          password: 'lp',
          passwordHistory: [],
        };
        store.setState({ items: [localItem] });

        const result = await lifecycle.mergeVaults();
        expect(result.success).toBe(true);

        const remoteItems = await adapter.listItems();
        // Both items should be on the remote by the time mergeVaults returns.
        expect(new Set(remoteItems)).toEqual(new Set([localItem.id, remoteItem.id]));
        expect(lifecycle.engine?.isSyncing()).toBe(false);
      }
    });
  });

  describe('restoreFromCloud progress', () => {
    it(
      'does not delete local storage when remote item integrity fails',
      { timeout: 30_000 },
      async () => {
        const { store, header } = await createTestVaultStore();
        const adapter = new MemoryAdapter();
        const { header: cloudHeader, dek: cloudDek } = await sharedRemoteVault();
        const headerBytes = serializeVaultHeader(cloudHeader);
        const now = new Date().toISOString();
        const itemId = '00000000-0000-4000-a000-000000000099';
        const item: VaultItem = {
          id: itemId,
          type: 'credential',
          name: 'Tampered Item',
          tags: [],
          createdAt: now,
          updatedAt: now,
          favorite: false,
          username: 'user',
          password: 'pass',
          passwordHistory: [],
        };
        const encrypted = encrypt(new TextEncoder().encode(JSON.stringify(item)), cloudDek);
        await adapter.writeItem(itemId, encrypted);

        const manifest: SyncManifest = {
          version: 2,
          lastModified: now,
          items: {
            [itemId]: { updatedAt: now, hash: hashEncryptedItem(new Uint8Array([1, 2, 3])) },
          },
        };
        const { salt: syncSalt, mek } = await sharedRemoteMek();
        await adapter.writeVaultBlob(
          encryptVaultBlob(manifest, headerBytes, mek, syncSalt, REMOTE_PARAMS),
        );

        const factoryModule = await import('../config/factory.js');
        const spy = vi
          .spyOn(factoryModule, 'createAdapterFromConfig')
          .mockReturnValue(
            adapter as unknown as ReturnType<typeof factoryModule.createAdapterFromConfig>,
          );

        try {
          const lifecycle = new SyncLifecycle({
            store,
            storage,
            platformCallbacks: {},
            callbacks,
            getHeader: () => header,
          });

          const config: SyncConfig = {
            provider: 'webdav',
            webdavUrl: 'https://example.com/dav',
            webdavUsername: 'user',
            webdavPassword: 'pass',
          };

          const result = await lifecycle.restoreFromCloud(config, TEST_PASSWORD);

          expect(result.success).toBe(false);
          expect(result.error).toContain('Remote item integrity check failed');
          expect(storage.saveVaultHeader).not.toHaveBeenCalled();
          expect(storage.deleteAllItems).not.toHaveBeenCalled();
        } finally {
          spy.mockRestore();
        }
      },
    );

    it(
      'does not delete local storage when a manifest item is missing',
      { timeout: 30_000 },
      async () => {
        const { store, header } = await createTestVaultStore();
        const adapter = new MemoryAdapter();
        const { header: cloudHeader } = await sharedRemoteVault();
        const headerBytes = serializeVaultHeader(cloudHeader);
        const now = new Date().toISOString();
        const missingItemId = '00000000-0000-4000-a000-000000000098';

        const manifest: SyncManifest = {
          version: 2,
          lastModified: now,
          items: {
            [missingItemId]: { updatedAt: now, hash: 'deadbeef' },
          },
        };
        const { salt: syncSalt, mek } = await sharedRemoteMek();
        await adapter.writeVaultBlob(
          encryptVaultBlob(manifest, headerBytes, mek, syncSalt, REMOTE_PARAMS),
        );

        const factoryModule = await import('../config/factory.js');
        const spy = vi
          .spyOn(factoryModule, 'createAdapterFromConfig')
          .mockReturnValue(
            adapter as unknown as ReturnType<typeof factoryModule.createAdapterFromConfig>,
          );

        try {
          const lifecycle = new SyncLifecycle({
            store,
            storage,
            platformCallbacks: {},
            callbacks,
            getHeader: () => header,
          });

          const config: SyncConfig = {
            provider: 'webdav',
            webdavUrl: 'https://example.com/dav',
            webdavUsername: 'user',
            webdavPassword: 'pass',
          };

          const result = await lifecycle.restoreFromCloud(config, TEST_PASSWORD);

          expect(result.success).toBe(false);
          expect(result.error).toContain('Remote item missing');
          expect(storage.saveVaultHeader).not.toHaveBeenCalled();
          expect(storage.deleteAllItems).not.toHaveBeenCalled();
        } finally {
          spy.mockRestore();
        }
      },
    );

    it('should fire downloading and importing progress events', { timeout: 30000 }, async () => {
      const { store, header } = await createTestVaultStore();

      // Build a MemoryAdapter with a valid encrypted vault
      const adapter = new MemoryAdapter();
      const { header: cloudHeader, dek: cloudDek } = await sharedRemoteVault();
      const headerBytes = serializeVaultHeader(cloudHeader);

      // Create two valid VaultItem objects
      const itemId1 = '00000000-0000-4000-a000-000000000001';
      const itemId2 = '00000000-0000-4000-a000-000000000002';
      const now = new Date().toISOString();
      const item1: VaultItem = {
        id: itemId1,
        type: 'credential',
        name: 'Test Credential 1',
        tags: [],
        createdAt: now,
        updatedAt: now,
        favorite: false,
        username: 'user1',
        password: 'pass1',
        passwordHistory: [],
      };
      const item2: VaultItem = {
        id: itemId2,
        type: 'credential',
        name: 'Test Credential 2',
        tags: [],
        createdAt: now,
        updatedAt: now,
        favorite: false,
        username: 'user2',
        password: 'pass2',
        passwordHistory: [],
      };

      // Encrypt items with the cloud DEK and write to adapter
      const enc1 = encrypt(new TextEncoder().encode(JSON.stringify(item1)), cloudDek);
      const enc2 = encrypt(new TextEncoder().encode(JSON.stringify(item2)), cloudDek);
      await adapter.writeItem(itemId1, enc1);
      await adapter.writeItem(itemId2, enc2);

      // Build manifest and encrypted vault blob
      const manifest: SyncManifest = {
        version: 2,
        lastModified: now,
        items: {
          [itemId1]: { updatedAt: now, hash: hashEncryptedItem(enc1) },
          [itemId2]: { updatedAt: now, hash: hashEncryptedItem(enc2) },
        },
      };
      const { salt: syncSalt, mek } = await sharedRemoteMek();
      const blobData = encryptVaultBlob(manifest, headerBytes, mek, syncSalt, REMOTE_PARAMS);
      await adapter.writeVaultBlob(blobData);

      // Mock createAdapterFromConfig to return our adapter
      const factoryModule = await import('../config/factory.js');
      const spy = vi
        .spyOn(factoryModule, 'createAdapterFromConfig')
        .mockReturnValue(
          adapter as unknown as ReturnType<typeof factoryModule.createAdapterFromConfig>,
        );

      const lifecycle = new SyncLifecycle({
        store,
        storage,
        platformCallbacks: {},
        callbacks,
        getHeader: () => header,
      });

      const progressEvents: RestoreProgressEvent[] = [];
      const onProgress = (event: RestoreProgressEvent) => {
        progressEvents.push({ ...event });
      };

      const config: SyncConfig = {
        provider: 'webdav',
        webdavUrl: 'https://example.com/dav',
        webdavUsername: 'user',
        webdavPassword: 'pass',
      };

      const result = await lifecycle.restoreFromCloud(config, TEST_PASSWORD, onProgress);

      expect(result.success).toBe(true);
      expect(result.itemCount).toBe(2);

      // Verify downloading events fired
      const downloadingEvents = progressEvents.filter((e) => e.phase === 'downloading');
      expect(downloadingEvents.length).toBeGreaterThanOrEqual(1);

      // Verify importing events fired
      const importingEvents = progressEvents.filter((e) => e.phase === 'importing');
      expect(importingEvents.length).toBe(2);
      expect(importingEvents[0]).toEqual({ phase: 'importing', completed: 1, total: 2 });
      expect(importingEvents[1]).toEqual({ phase: 'importing', completed: 2, total: 2 });

      spy.mockRestore();
    });
  });

  // ---------------------------------------------------------------------------
  // Restore / replace-local must validate every remote item before touching
  // local storage (PQC audit L7). One corrupt or schema-drifted remote item
  // used to abort the restore *after* deleteAllItems() had already wiped the
  // local vault.
  // ---------------------------------------------------------------------------

  describe('restore never touches local data when a remote item is invalid', () => {
    const now = '2026-12-01T00:00:00.000Z';

    function credential(id: string, name: string): VaultItem {
      return {
        id,
        type: 'credential',
        name,
        tags: [],
        createdAt: now,
        updatedAt: now,
        favorite: false,
        username: 'u',
        password: 'p',
        passwordHistory: [],
      };
    }

    /** Stateful storage: lets us assert the local vault is byte-for-byte intact. */
    function createStatefulStorage(): PlatformStorage & {
      items: Map<string, string>;
      header: () => string | null;
    } {
      const items = new Map<string, string>();
      let headerB64: string | null = 'LOCAL-HEADER';
      let setupComplete = true;
      let syncConfig: Uint8Array | null = null;
      return {
        items,
        header: () => headerB64,
        loadSyncConfigFile: vi.fn(async () => syncConfig),
        saveSyncConfigFile: vi.fn(async (d: Uint8Array) => {
          syncConfig = d;
        }),
        deleteSyncConfigFile: vi.fn(async () => {
          syncConfig = null;
        }),
        saveEncryptedItem: vi.fn(async (id: string, _t: string, b64: string) => {
          items.set(id, b64);
        }),
        loadAllEncryptedItems: vi.fn(async () =>
          [...items].map(([id, encrypted_data]) => ({ id, encrypted_data })),
        ),
        deleteAllItems: vi.fn(async () => {
          items.clear();
        }),
        saveVaultHeader: vi.fn(async (b64: string) => {
          headerB64 = b64;
        }),
        loadVaultHeader: vi.fn(async () => headerB64),
        setVaultSetupComplete: vi.fn(async (c: boolean) => {
          setupComplete = c;
          void setupComplete;
        }),
        setSyncUrlPrefix: vi.fn(async () => {}),
      };
    }

    /**
     * Seed the remote with a valid vault blob whose manifest lists every
     * entry with a *correct* hash — so the download-time integrity check
     * passes and only decryption / validation can catch the bad entry.
     */
    async function seedRemote(
      adapter: MemoryAdapter,
      build: (dek: Uint8Array) => Array<{ id: string; bytes: Uint8Array }>,
    ): Promise<void> {
      const { header: cloudHeader, dek: cloudDek } = await sharedRemoteVault();
      const manifest: SyncManifest = { version: 2, lastModified: now, items: {} };
      for (const { id, bytes } of build(cloudDek)) {
        await adapter.writeItem(id, bytes);
        manifest.items[id] = { updatedAt: now, hash: hashEncryptedItem(bytes) };
      }
      const { salt, mek } = await sharedRemoteMek();
      await adapter.writeVaultBlob(
        encryptVaultBlob(manifest, serializeVaultHeader(cloudHeader), mek, salt, REMOTE_PARAMS),
      );
    }

    const enc = (value: unknown, key: Uint8Array) =>
      encrypt(new TextEncoder().encode(JSON.stringify(value)), key);

    const GOOD_1 = '00000000-0000-4000-a000-000000000101';
    const GOOD_2 = '00000000-0000-4000-a000-000000000102';
    const BAD = '00000000-0000-4000-a000-000000000103';

    const badCases: Array<[string, (dek: Uint8Array) => Uint8Array, RegExp]> = [
      [
        'encrypted under a different key (undecryptable)',
        () => enc(credential(BAD, 'x'), randomBytes(32)),
        new RegExp(`Remote item ${BAD} could not be decrypted or validated`),
      ],
      [
        'schema-drifted (decrypts but fails VaultItemSchema)',
        (dek) => enc({ id: BAD, type: 'credential', futureField: true }, dek),
        new RegExp(`Remote item ${BAD} could not be decrypted or validated`),
      ],
      [
        'not JSON',
        (dek) => encrypt(new TextEncoder().encode('not json {'), dek),
        new RegExp(`Remote item ${BAD} could not be decrypted or validated`),
      ],
      [
        'stored under a manifest id that does not match its authenticated id',
        (dek) => enc(credential(GOOD_1, 'duplicate of good-1'), dek),
        new RegExp(`Remote item ${BAD} does not match its manifest entry`),
      ],
    ];

    async function setup() {
      const { store, header } = await createTestVaultStore();
      const statefulStorage = createStatefulStorage();
      statefulStorage.items.set('local-1', 'LOCAL-ITEM-1');
      statefulStorage.items.set('local-2', 'LOCAL-ITEM-2');
      const adapter = new MemoryAdapter();
      const lifecycle = new SyncLifecycle({
        store,
        storage: statefulStorage,
        callbacks,
        getHeader: () => header,
        adapterOverrides: { adapterFactory: () => adapter },
      });
      return { lifecycle, adapter, statefulStorage, store };
    }

    function expectLocalUntouched(s: ReturnType<typeof createStatefulStorage>) {
      expect(s.deleteAllItems).not.toHaveBeenCalled();
      expect(s.saveEncryptedItem).not.toHaveBeenCalled();
      expect(s.saveVaultHeader).not.toHaveBeenCalled();
      expect(s.setVaultSetupComplete).not.toHaveBeenCalled();
      expect(s.saveSyncConfigFile).not.toHaveBeenCalled();
      expect(s.header()).toBe('LOCAL-HEADER');
      expect([...s.items]).toEqual([
        ['local-1', 'LOCAL-ITEM-1'],
        ['local-2', 'LOCAL-ITEM-2'],
      ]);
    }

    const config: SyncConfig = {
      provider: 'webdav',
      webdav: { url: 'https://example.com/dav', username: 'u', password: 'p' },
    };

    it.each(badCases)(
      'restoreFromCloud aborts with local vault intact when a remote item is %s',
      { timeout: 30_000 },
      async (_label, makeBad, expectedError) => {
        const { lifecycle, adapter, statefulStorage } = await setup();
        await seedRemote(adapter, (dek) => [
          { id: GOOD_1, bytes: enc(credential(GOOD_1, 'one'), dek) },
          { id: BAD, bytes: makeBad(dek) },
          { id: GOOD_2, bytes: enc(credential(GOOD_2, 'two'), dek) },
        ]);

        const result = await lifecycle.restoreFromCloud(config, TEST_PASSWORD);

        expect(result.success).toBe(false);
        expect(result.error).toMatch(expectedError);
        expectLocalUntouched(statefulStorage);
        expect(callbacks.onConfigChanged).not.toHaveBeenCalled();
      },
    );

    it(
      'replaceLocal aborts with local vault intact when a remote item is corrupt',
      { timeout: 30_000 },
      async () => {
        const { lifecycle, adapter, statefulStorage } = await setup();
        // Configure sync without writing through the stateful storage's
        // sync-config spy (saveConfig persists the config).
        await lifecycle.saveConfig({ ...config, masterPassword: TEST_PASSWORD });
        vi.mocked(statefulStorage.saveSyncConfigFile).mockClear();
        vi.mocked(callbacks.onConfigChanged).mockClear();

        await seedRemote(adapter, (dek) => [
          { id: GOOD_1, bytes: enc(credential(GOOD_1, 'one'), dek) },
          { id: BAD, bytes: enc(credential(BAD, 'bad'), randomBytes(32)) },
        ]);

        const result = await lifecycle.replaceLocal();

        expect(result.success).toBe(false);
        expectLocalUntouched(statefulStorage);
        expect(callbacks.onMismatchCleared).not.toHaveBeenCalled();
      },
    );

    it(
      'mergeVaults aborts without touching local storage or the store when a remote item is corrupt',
      { timeout: 30_000 },
      async () => {
        const { lifecycle, adapter, statefulStorage, store } = await setup();
        await lifecycle.saveConfig({ ...config, masterPassword: TEST_PASSWORD });
        vi.mocked(statefulStorage.saveSyncConfigFile).mockClear();
        const localItem = credential('00000000-0000-4000-a000-000000000200', 'local');
        store.setState({ items: [localItem] });

        await seedRemote(adapter, (dek) => [
          { id: GOOD_1, bytes: enc(credential(GOOD_1, 'one'), dek) },
          { id: BAD, bytes: enc({ id: BAD, nonsense: 1 }, dek) },
        ]);

        const engineBefore = lifecycle.engine;
        expect(engineBefore).not.toBeNull();

        const result = await lifecycle.mergeVaults();

        expect(result.success).toBe(false);
        expect(result.error).toMatch(new RegExp(`Remote item ${BAD}`));
        expectLocalUntouched(statefulStorage);
        expect(store.getState().items).toEqual([localItem]);
        // Validation failed before anything was mutated, so the running engine
        // must be left alone — not torn down, silently stopping background sync.
        expect(lifecycle.engine).toBe(engineBefore);
      },
    );

    it(
      'mergeVaults restarts background sync when it fails after tearing the engine down',
      { timeout: 30_000 },
      async () => {
        const { lifecycle, adapter, statefulStorage } = await setup();
        await lifecycle.saveConfig({ ...config, masterPassword: TEST_PASSWORD });
        const engineBefore = lifecycle.engine;
        expect(engineBefore).not.toBeNull();

        await seedRemote(adapter, (dek) => [
          { id: GOOD_1, bytes: enc(credential(GOOD_1, 'one'), dek) },
        ]);
        // Fails during persistence, i.e. after the old engine was torn down.
        vi.mocked(statefulStorage.deleteAllItems).mockRejectedValueOnce(new Error('disk full'));

        const result = await lifecycle.mergeVaults();

        expect(result).toEqual({ success: false, error: 'disk full' });
        expect(lifecycle.engine).not.toBeNull();
        expect(lifecycle.engine).not.toBe(engineBefore);
        lifecycle.teardown();
      },
    );

    it(
      'restoreFromCloud replaces the local vault once every remote item validates',
      { timeout: 30_000 },
      async () => {
        const { lifecycle, adapter, statefulStorage } = await setup();
        await seedRemote(adapter, (dek) => [
          { id: GOOD_1, bytes: enc(credential(GOOD_1, 'one'), dek) },
          { id: GOOD_2, bytes: enc(credential(GOOD_2, 'two'), dek) },
        ]);

        const result = await lifecycle.restoreFromCloud(config, TEST_PASSWORD);

        expect(result).toEqual({ success: true, itemCount: 2 });
        expect(new Set(statefulStorage.items.keys())).toEqual(new Set([GOOD_1, GOOD_2]));
        expect(statefulStorage.header()).not.toBe('LOCAL-HEADER');
        expect(statefulStorage.setVaultSetupComplete).toHaveBeenCalledWith(true);
      },
    );
  });

  // ---------------------------------------------------------------------------
  // The engine must label the blobs it writes with the params its MEK was
  // actually derived with (the remote preamble's), not the local header's.
  // ---------------------------------------------------------------------------

  describe('sync engine MEK params', () => {
    it(
      'writes the blob preamble with the remote MEK params when they differ from the header params',
      { timeout: 30_000 },
      async () => {
        const { store, header } = await createTestVaultStore(); // header uses LOCAL_PARAMS
        const remoteParams = { t: 3, m: 19_456, p: 1, dkLen: 32 };
        expect(remoteParams).not.toEqual(header.argon2Params);

        // Remote blob written by another device with different (valid) params
        // and no vaultId, so the engine proceeds to sync and rewrite it.
        const adapter = new MemoryAdapter();
        const remoteSalt = generateSyncSalt();
        const remoteMek = await deriveMEK(TEST_PASSWORD, remoteSalt, remoteParams);
        const manifest: SyncManifest = { version: 2, lastModified: '', items: {} };
        await adapter.writeVaultBlob(
          encryptVaultBlob(
            manifest,
            serializeVaultHeader(header),
            remoteMek,
            remoteSalt,
            remoteParams,
          ),
        );

        const lifecycle = new SyncLifecycle({
          store,
          storage,
          callbacks,
          getHeader: () => header,
          adapterOverrides: { adapterFactory: () => adapter },
        });
        await lifecycle.saveConfig({
          provider: 'webdav',
          masterPassword: TEST_PASSWORD,
          webdav: { url: 'https://example.com/dav', username: 'u', password: 'p' },
        });
        const synced = await lifecycle.triggerSync();
        expect(synced.error).toBeNull();

        // The rewritten blob must still be readable from its own preamble.
        const blob = (await adapter.readVaultBlob())!;
        expect(readPreambleFromBlob(blob).argon2Params).toEqual(remoteParams);
        expect(() => decryptVaultBlob(blob, remoteMek)).not.toThrow();
      },
    );
  });
});
