import { describe, it, expect, beforeEach, vi } from 'vitest';
import { SyncEngine } from './sync-engine.js';
import type { SyncableStore } from './sync-engine.js';
import { MemoryAdapter } from '../adapters/memory-adapter.js';
import { createVaultStore } from '../../store/vault-store.js';
import { createVaultHeader, serializeVaultHeader } from '../../crypto/vault-header.js';
import { generateRecoveryKey } from '../../crypto/recovery.js';
import { encrypt } from '../../crypto/encryption.js';
import type { Argon2Params } from '../../crypto/constants.js';
import type { SyncManifest } from './types.js';
import { encryptVaultBlob, decryptVaultBlob } from '../blob/vault-blob.js';
import { deriveMEK, generateSyncSalt } from '../blob/mek.js';
import { hashEncryptedItem } from './item-hash.js';
import { restoreFromCloud } from '../lifecycle/restore.js';

const TEST_PARAMS: Argon2Params = { t: 1, m: 256, p: 1, dkLen: 32 };
const MASTER_PASSWORD = 'sync-engine-test';
const TEST_HEADER_BYTES = new Uint8Array(64);

let sharedMek: Uint8Array;
let sharedSalt: Uint8Array;

async function ensureMek() {
  if (!sharedMek) {
    sharedSalt = generateSyncSalt();
    sharedMek = await deriveMEK('test-pass', sharedSalt, TEST_PARAMS);
  }
  return { mek: sharedMek, syncSalt: sharedSalt };
}

async function makeUnlockedStore() {
  const { raw: recoveryRaw } = generateRecoveryKey();
  const { header } = await createVaultHeader(MASTER_PASSWORD, recoveryRaw, TEST_PARAMS);
  const store = createVaultStore();
  store.getState().loadHeader(header);
  await store.getState().unlock(MASTER_PASSWORD, []);
  return store;
}

async function makeSyncEngineOptions(adapter: MemoryAdapter, store: SyncableStore) {
  const { mek, syncSalt } = await ensureMek();
  return {
    adapter,
    store,
    mek,
    syncSalt,
    vaultHeaderBytes: TEST_HEADER_BYTES,
    argon2Params: TEST_PARAMS,
  };
}

describe('SyncEngine', () => {
  let adapter: MemoryAdapter;
  let store: ReturnType<typeof createVaultStore>;
  let engine: SyncEngine;

  beforeEach(async () => {
    adapter = new MemoryAdapter();
    store = await makeUnlockedStore();
    // Augment real store with getVaultId for SyncableStore interface
    const syncStore = Object.assign(store, { getVaultId: () => 'test-vault-id' });
    const opts = await makeSyncEngineOptions(adapter, syncStore);
    engine = new SyncEngine(opts);
  });

  describe('sync()', () => {
    it('should push local items to empty remote', async () => {
      store.getState().addItem({
        type: 'credential',
        name: 'Test',
        tags: [],
        favorite: false,
        username: 'user',
        password: 'pass',
      });

      const result = await engine.sync();
      expect(result.pushed).toBe(1);
      expect(result.pulled).toBe(0);

      const { mek } = await ensureMek();
      const blob = await adapter.readVaultBlob();
      const decoded = decryptVaultBlob(blob!, mek);
      expect(Object.keys(decoded.manifest.items)).toHaveLength(1);
    });

    it('should pull remote items into empty local store', async () => {
      // Add and push an item
      const id = store.getState().addItem({
        type: 'credential',
        name: 'Remote Item',
        tags: [],
        favorite: false,
        username: 'remote-user',
        password: 'remote-pass',
      });
      await engine.sync();

      // Delete locally (without recording tombstone — simulates "new device with no items")
      store.getState().deleteItem(id);
      expect(store.getState().items).toHaveLength(0);

      // Create fresh engine with same adapter (simulates new device)
      const syncStore = Object.assign(store, { getVaultId: () => 'test-vault-id' });
      const opts = await makeSyncEngineOptions(adapter, syncStore);
      const newEngine = new SyncEngine(opts);
      const result = await newEngine.sync();
      expect(result.pulled).toBe(1);
      expect(store.getState().items).toHaveLength(1);
    });

    it('should propagate tombstones', async () => {
      const { mek } = await ensureMek();
      const id = store.getState().addItem({
        type: 'credential',
        name: 'To Delete',
        tags: [],
        favorite: false,
        username: 'user',
        password: 'pass',
      });
      await engine.sync();

      // Delete locally and record tombstone
      store.getState().deleteItem(id);
      engine.recordTombstone(id);
      const result = await engine.sync();

      expect(result.deleted).toBeGreaterThanOrEqual(1);
      const remoteItem = await adapter.readItem(id);
      expect(remoteItem).toBeNull();
      const blob = await adapter.readVaultBlob();
      const decoded = decryptVaultBlob(blob!, mek);
      expect(decoded.manifest.tombstones).toHaveProperty(id);
    });

    it('should return zeros for empty sync', async () => {
      const result = await engine.sync();
      expect(result).toEqual({ pulled: 0, pushed: 0, deleted: 0, conflicts: 0 });
    });

    it(
      'preserves remote item hashes when a fresh engine does not upload unchanged items',
      { timeout: 30_000 },
      async () => {
        // restoreFromCloud validates the params, so this test needs the shipped preset.
        const restoreParams: Argon2Params = { t: 2, m: 19_456, p: 1, dkLen: 32 };
        const restorePassword = 'sync-restore-test';
        const { raw: recoveryRaw } = generateRecoveryKey();
        const { header } = await createVaultHeader(MASTER_PASSWORD, recoveryRaw, restoreParams);
        const restoreStore = createVaultStore();
        restoreStore.getState().loadHeader(header);
        await restoreStore.getState().unlock(MASTER_PASSWORD, []);
        const syncStore = Object.assign(restoreStore, { getVaultId: () => header.vaultId });
        const syncSalt = generateSyncSalt();
        const mek = await deriveMEK(restorePassword, syncSalt, restoreParams);
        const restoreAdapter = new MemoryAdapter();
        const vaultHeaderBytes = serializeVaultHeader(header);

        const firstEngine = new SyncEngine({
          adapter: restoreAdapter,
          store: syncStore,
          mek,
          syncSalt,
          vaultHeaderBytes,
          argon2Params: restoreParams,
        });
        const id = restoreStore.getState().addItem({
          type: 'credential',
          name: 'Restarted Item',
          tags: [],
          favorite: false,
          username: 'user',
          password: 'pass',
        });
        await firstEngine.sync();

        const remoteItem = await restoreAdapter.readItem(id);
        expect(remoteItem).not.toBeNull();

        const secondEngine = new SyncEngine({
          adapter: restoreAdapter,
          store: syncStore,
          mek,
          syncSalt,
          vaultHeaderBytes,
          argon2Params: restoreParams,
        });
        const result = await secondEngine.sync();

        expect(result).toEqual({ pulled: 0, pushed: 0, deleted: 0, conflicts: 0 });
        const committedBlob = await restoreAdapter.readVaultBlob();
        const committedManifest = decryptVaultBlob(committedBlob!, mek).manifest;
        expect(committedManifest.items[id]?.hash).toBe(hashEncryptedItem(remoteItem!));

        const restored = await restoreFromCloud(restoreAdapter, restorePassword);
        expect(restored.encryptedItems).toHaveLength(1);
      },
    );

    it('should push multiple items (10 items to empty remote)', async () => {
      for (let i = 0; i < 10; i++) {
        store.getState().addItem({
          type: 'credential',
          name: `Item ${i}`,
          tags: [],
          favorite: false,
          username: `user${i}`,
          password: `pass${i}`,
        });
      }

      const result = await engine.sync();
      expect(result.pushed).toBe(10);
      expect(result.pulled).toBe(0);

      const { mek } = await ensureMek();
      const blob = await adapter.readVaultBlob();
      const decoded = decryptVaultBlob(blob!, mek);
      expect(Object.keys(decoded.manifest.items)).toHaveLength(10);
    });

    it('should write all items concurrently via adapter spy', async () => {
      for (let i = 0; i < 6; i++) {
        store.getState().addItem({
          type: 'credential',
          name: `Concurrent ${i}`,
          tags: [],
          favorite: false,
          username: `u${i}`,
          password: `p${i}`,
        });
      }

      const writeItemSpy = vi.spyOn(adapter, 'writeItem');
      const result = await engine.sync();

      expect(result.pushed).toBe(6);
      expect(writeItemSpy).toHaveBeenCalledTimes(6);
      // All 6 item IDs were written (order may vary due to concurrency)
      const writtenIds = writeItemSpy.mock.calls.map((c) => c[0]);
      const localIds = store.getState().items.map((i) => i.id);
      expect(writtenIds.sort()).toEqual(localIds.sort());
    });

    it('should not run concurrent syncs (mutex)', async () => {
      store.getState().addItem({
        type: 'credential',
        name: 'Test',
        tags: [],
        favorite: false,
        username: 'user',
        password: 'pass',
      });

      const sync1 = engine.sync();
      const sync2 = engine.sync();
      const [result1, result2] = await Promise.all([sync1, sync2]);

      // One does work, the other returns zeros (queued for later via scheduleSync)
      const totalPushed = result1.pushed + result2.pushed;
      expect(totalPushed).toBeGreaterThanOrEqual(1);
    });

    it('waits for a queued manual sync before resolving', async () => {
      const { mek } = await ensureMek();
      const id = store.getState().addItem({
        type: 'credential',
        name: 'Queued Delete',
        tags: [],
        favorite: false,
        username: 'user',
        password: 'pass',
      });
      await engine.sync();

      const readVaultBlob = adapter.readVaultBlob.bind(adapter);
      let releaseRead: (() => void) | null = null;
      let delayed = false;
      vi.spyOn(adapter, 'readVaultBlob').mockImplementation(async () => {
        if (!delayed) {
          delayed = true;
          await new Promise<void>((resolve) => {
            releaseRead = resolve;
          });
        }
        return readVaultBlob();
      });

      const inFlightSync = engine.sync();
      await vi.waitFor(() => expect(engine.isSyncing()).toBe(true));

      store.getState().deleteItem(id);
      engine.recordTombstone(id);

      let queuedResolved = false;
      const queuedSync = engine.sync().then((result) => {
        queuedResolved = true;
        return result;
      });

      await Promise.resolve();
      expect(queuedResolved).toBe(false);

      releaseRead?.();
      await inFlightSync;
      const queuedResult = await queuedSync;

      expect(queuedResult.deleted).toBeGreaterThanOrEqual(1);
      await expect(adapter.readItem(id)).resolves.toBeNull();
      const blob = await adapter.readVaultBlob();
      const decoded = decryptVaultBlob(blob!, mek);
      expect(decoded.manifest.tombstones).toHaveProperty(id);
      expect(decoded.manifest.items).not.toHaveProperty(id);
    });
  });

  describe('isSyncing()', () => {
    it('should return false when not syncing', () => {
      expect(engine.isSyncing()).toBe(false);
    });
  });

  describe('recordTombstone()', () => {
    it('should record a tombstone for a deleted item', async () => {
      const { mek } = await ensureMek();
      const id = store.getState().addItem({
        type: 'credential',
        name: 'Test',
        tags: [],
        favorite: false,
        username: 'user',
        password: 'pass',
      });
      await engine.sync();

      store.getState().deleteItem(id);
      engine.recordTombstone(id);
      await engine.sync();

      const blob = await adapter.readVaultBlob();
      const decoded = decryptVaultBlob(blob!, mek);
      expect(decoded.manifest.tombstones).toHaveProperty(id);
      expect(decoded.manifest.items).not.toHaveProperty(id);
    });
  });

  describe('periodic sync', () => {
    beforeEach(() => {
      vi.useFakeTimers();
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    it('should call sync() at the configured interval', async () => {
      const syncSpy = vi.spyOn(engine, 'sync').mockResolvedValue({
        pushed: 0,
        pulled: 0,
        deleted: 0,
        conflicts: 0,
      });

      engine.startPeriodicSync(60_000);

      await vi.advanceTimersByTimeAsync(60_000);
      expect(syncSpy).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(60_000);
      expect(syncSpy).toHaveBeenCalledTimes(2);

      engine.stopPeriodicSync();
    });

    it('should not call sync() if already syncing', async () => {
      vi.spyOn(engine, 'isSyncing').mockReturnValue(true);
      const syncSpy = vi.spyOn(engine, 'sync');

      engine.startPeriodicSync(60_000);

      await vi.advanceTimersByTimeAsync(60_000);
      expect(syncSpy).not.toHaveBeenCalled();

      engine.stopPeriodicSync();
    });

    it('should stop periodic sync when stopPeriodicSync is called', async () => {
      const syncSpy = vi.spyOn(engine, 'sync').mockResolvedValue({
        pushed: 0,
        pulled: 0,
        deleted: 0,
        conflicts: 0,
      });

      engine.startPeriodicSync(60_000);
      engine.stopPeriodicSync();

      await vi.advanceTimersByTimeAsync(120_000);
      expect(syncSpy).not.toHaveBeenCalled();
    });

    it('should replace previous periodic timer on restart', async () => {
      const syncSpy = vi.spyOn(engine, 'sync').mockResolvedValue({
        pushed: 0,
        pulled: 0,
        deleted: 0,
        conflicts: 0,
      });

      engine.startPeriodicSync(60_000);
      engine.startPeriodicSync(30_000);

      await vi.advanceTimersByTimeAsync(30_000);
      expect(syncSpy).toHaveBeenCalledTimes(1);

      engine.stopPeriodicSync();
    });

    it('should swallow sync() rejections so they do not become unhandled', async () => {
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const syncSpy = vi
        .spyOn(engine, 'sync')
        .mockRejectedValue(new Error('Dropbox upload failed (HTTP 429)'));

      engine.startPeriodicSync(60_000);
      await vi.advanceTimersByTimeAsync(60_000);
      // The interval should still be scheduled — another tick should run.
      await vi.advanceTimersByTimeAsync(60_000);

      expect(syncSpy).toHaveBeenCalledTimes(2);
      expect(warnSpy).toHaveBeenCalledWith(
        'Periodic sync failed:',
        'Dropbox upload failed (HTTP 429)',
      );

      engine.stopPeriodicSync();
      warnSpy.mockRestore();
    });
  });
});

// ---------------------------------------------------------------------------
// Vault ID mismatch detection tests (use mock store for isolation)
// ---------------------------------------------------------------------------

function createMockStore(vaultId = 'test-vault-id'): SyncableStore {
  let items: import('../../models/vault-item.js').VaultItem[] = [];
  const dek = new Uint8Array(32);

  return {
    getState: () => ({
      status: 'unlocked' as const,
      items,
      encryptItem: () => new Uint8Array([1, 2, 3]),
      getDEK: () => dek,
    }),
    setState: (partial: Partial<{ items: import('../../models/vault-item.js').VaultItem[] }>) => {
      if (partial.items) items = partial.items;
    },
    getVaultId: () => vaultId,
  };
}

describe('vault ID mismatch detection', () => {
  it('calls onVaultMismatch when remote vaultId differs from local', async () => {
    const adapter = new MemoryAdapter();
    const mockStore = createMockStore('local-vault-id');
    const onVaultMismatch = vi.fn();
    const { mek, syncSalt } = await ensureMek();

    // Seed remote with an encrypted vault blob containing a different vaultId
    const remoteManifest: SyncManifest = {
      version: 2,
      lastModified: new Date().toISOString(),
      items: {},
      tombstones: {},
      vaultId: 'remote-vault-id',
    };
    const blob = encryptVaultBlob(remoteManifest, TEST_HEADER_BYTES, mek, syncSalt, TEST_PARAMS);
    await adapter.writeVaultBlob(blob);

    const engine = new SyncEngine({
      adapter,
      store: mockStore,
      mek,
      syncSalt,
      vaultHeaderBytes: TEST_HEADER_BYTES,
      argon2Params: TEST_PARAMS,
      onVaultMismatch,
    });
    const result = await engine.sync();

    expect(onVaultMismatch).toHaveBeenCalledWith(
      expect.objectContaining({
        localVaultId: 'local-vault-id',
        remoteVaultId: 'remote-vault-id',
        canRestore: true,
      }),
    );
    expect(result).toEqual({ pushed: 0, pulled: 0, deleted: 0, conflicts: 0 });
  });

  it('does NOT trigger when vaultIds match', async () => {
    const adapter = new MemoryAdapter();
    const mockStore = createMockStore('same-vault-id');
    const onVaultMismatch = vi.fn();
    const { mek, syncSalt } = await ensureMek();

    const remoteManifest: SyncManifest = {
      version: 2,
      lastModified: new Date().toISOString(),
      items: {},
      tombstones: {},
      vaultId: 'same-vault-id',
    };
    const blob = encryptVaultBlob(remoteManifest, TEST_HEADER_BYTES, mek, syncSalt, TEST_PARAMS);
    await adapter.writeVaultBlob(blob);

    const engine = new SyncEngine({
      adapter,
      store: mockStore,
      mek,
      syncSalt,
      vaultHeaderBytes: TEST_HEADER_BYTES,
      argon2Params: TEST_PARAMS,
      onVaultMismatch,
    });
    await engine.sync();

    expect(onVaultMismatch).not.toHaveBeenCalled();
  });

  it('does NOT trigger when remote is empty (fresh cloud)', async () => {
    const adapter = new MemoryAdapter();
    const mockStore = createMockStore('local-vault-id');
    const onVaultMismatch = vi.fn();
    const { mek, syncSalt } = await ensureMek();

    // No vault blob written — adapter.readVaultBlob() returns null
    const engine = new SyncEngine({
      adapter,
      store: mockStore,
      mek,
      syncSalt,
      vaultHeaderBytes: TEST_HEADER_BYTES,
      argon2Params: TEST_PARAMS,
      onVaultMismatch,
    });
    await engine.sync();

    expect(onVaultMismatch).not.toHaveBeenCalled();
  });

  it('does NOT trigger when remote has no vaultId (legacy manifest)', async () => {
    const adapter = new MemoryAdapter();
    const mockStore = createMockStore('local-vault-id');
    const onVaultMismatch = vi.fn();
    const { mek, syncSalt } = await ensureMek();

    // Legacy manifest without vaultId field
    const remoteManifest: SyncManifest = {
      version: 2,
      lastModified: new Date().toISOString(),
      items: {},
      tombstones: {},
    };
    const blob = encryptVaultBlob(remoteManifest, TEST_HEADER_BYTES, mek, syncSalt, TEST_PARAMS);
    await adapter.writeVaultBlob(blob);

    const engine = new SyncEngine({
      adapter,
      store: mockStore,
      mek,
      syncSalt,
      vaultHeaderBytes: TEST_HEADER_BYTES,
      argon2Params: TEST_PARAMS,
      onVaultMismatch,
    });
    await engine.sync();

    expect(onVaultMismatch).not.toHaveBeenCalled();
  });
});

describe('SyncEngine path traversal protection', () => {
  it('should skip remote items whose encrypted blob hash does not match the manifest', async () => {
    const adapter = new MemoryAdapter();
    const store = await makeUnlockedStore();
    const syncStore = Object.assign(store, { getVaultId: () => 'test-vault-id' });
    const opts = await makeSyncEngineOptions(adapter, syncStore);
    const engine = new SyncEngine(opts);
    const { mek, syncSalt } = await ensureMek();

    const now = new Date().toISOString();
    const remoteItem = {
      id: '11111111-1111-4111-8111-111111111111',
      type: 'credential' as const,
      name: 'Remote Item',
      tags: [],
      createdAt: now,
      updatedAt: now,
      favorite: false,
      username: 'u',
      password: 'p',
      passwordHistory: [],
    };
    const encrypted = encrypt(
      new TextEncoder().encode(JSON.stringify(remoteItem)),
      store.getState().getDEK(),
    );
    await adapter.writeItem(remoteItem.id, encrypted);

    const manifest: SyncManifest = {
      version: 2,
      lastModified: now,
      vaultId: 'test-vault-id',
      items: {
        [remoteItem.id]: {
          updatedAt: now,
          hash: hashEncryptedItem(new Uint8Array([1, 2, 3])),
        },
      },
      tombstones: {},
    };
    const blob = encryptVaultBlob(manifest, TEST_HEADER_BYTES, mek, syncSalt, TEST_PARAMS);
    await adapter.writeVaultBlob(blob);

    const result = await engine.sync();

    expect(result.pulled).toBe(0);
    expect(store.getState().items.map((item) => item.id)).not.toContain(remoteItem.id);
  });

  it('should skip a remote item whose authenticated id differs from its manifest key', async () => {
    const adapter = new MemoryAdapter();
    const store = await makeUnlockedStore();
    const syncStore = Object.assign(store, { getVaultId: () => 'test-vault-id' });
    const engine = new SyncEngine(await makeSyncEngineOptions(adapter, syncStore));
    const { mek, syncSalt } = await ensureMek();

    // A local item, and a remote entry listed under a *different* id whose
    // ciphertext is a newer copy claiming to be the local item.
    const localId = store.getState().addItem({
      type: 'credential',
      name: 'Local',
      tags: [],
      favorite: false,
      username: 'u',
      password: 'local-pass',
    });
    const later = new Date(Date.now() + 60_000).toISOString();
    const manifestKey = '22222222-2222-4222-8222-222222222222';
    const impostor = {
      ...store.getState().items.find((i) => i.id === localId)!,
      name: 'Impostor',
      updatedAt: later,
    };
    const encrypted = encrypt(
      new TextEncoder().encode(JSON.stringify(impostor)),
      store.getState().getDEK(),
    );
    await adapter.writeItem(manifestKey, encrypted);
    const manifest: SyncManifest = {
      version: 2,
      lastModified: later,
      vaultId: 'test-vault-id',
      items: { [manifestKey]: { updatedAt: later, hash: hashEncryptedItem(encrypted) } },
      tombstones: {},
    };
    await adapter.writeVaultBlob(
      encryptVaultBlob(manifest, TEST_HEADER_BYTES, mek, syncSalt, TEST_PARAMS),
    );

    const result = await engine.sync();

    expect(result.pulled).toBe(0);
    const items = store.getState().items;
    expect(items.map((i) => i.name)).toEqual(['Local']);
  });

  it('should skip malformed item IDs from remote manifest during pull', async () => {
    const adapter = new MemoryAdapter();
    const store = await makeUnlockedStore();
    const syncStore = Object.assign(store, { getVaultId: () => 'test-vault-id' });
    const opts = await makeSyncEngineOptions(adapter, syncStore);
    const engine = new SyncEngine(opts);
    const { mek, syncSalt } = await ensureMek();

    // Seed a valid item remotely
    store.getState().addItem({
      type: 'credential',
      name: 'Valid',
      tags: [],
      favorite: false,
      username: 'u',
      password: 'p',
    });
    await engine.sync();

    // Tamper with the remote manifest to inject a path traversal ID
    const blob = await adapter.readVaultBlob();
    const decoded = decryptVaultBlob(blob!, mek);
    decoded.manifest.items['../../etc/passwd'] = {
      updatedAt: new Date().toISOString(),
      hash: 'deadbeef',
    };
    const tamperedBlob = encryptVaultBlob(
      decoded.manifest,
      TEST_HEADER_BYTES,
      mek,
      syncSalt,
      TEST_PARAMS,
    );
    await adapter.writeVaultBlob(tamperedBlob);

    // readItem should never be called with the malicious ID
    const readItemSpy = vi.spyOn(adapter, 'readItem');

    // Create fresh engine (simulates new device that sees the tampered manifest)
    store.getState().deleteItem(store.getState().items[0].id);
    const freshOpts = await makeSyncEngineOptions(adapter, syncStore);
    const freshEngine = new SyncEngine(freshOpts);
    await freshEngine.sync();

    // The traversal ID should have been skipped
    const calledIds = readItemSpy.mock.calls.map((c) => c[0]);
    expect(calledIds).not.toContain('../../etc/passwd');
  });

  it('should migrate legacy plaintext manifest to encrypted vault blob', async () => {
    const adapter = new MemoryAdapter();
    const store = await makeUnlockedStore();
    const syncStore = Object.assign(store, { getVaultId: () => 'test-vault-id' });
    const { mek, syncSalt } = await ensureMek();

    // Seed a legacy plaintext manifest (no vault.enc exists)
    const legacyManifest: SyncManifest = {
      version: 2,
      lastModified: new Date().toISOString(),
      items: {},
      tombstones: {},
    };
    adapter.setLegacyManifest(legacyManifest);

    // Verify no vault blob exists yet
    expect(await adapter.readVaultBlob()).toBeNull();
    expect(await adapter.readLegacyManifest()).not.toBeNull();

    const engine = new SyncEngine({
      adapter,
      store: syncStore,
      mek,
      syncSalt,
      vaultHeaderBytes: TEST_HEADER_BYTES,
      argon2Params: TEST_PARAMS,
    });
    await engine.sync();

    // After sync: vault blob should exist, legacy manifest should be deleted
    const vaultBlob = await adapter.readVaultBlob();
    expect(vaultBlob).not.toBeNull();
    const decoded = decryptVaultBlob(vaultBlob!, mek);
    expect(decoded.manifest.vaultId).toBe('test-vault-id');

    const legacy = await adapter.readLegacyManifest();
    expect(legacy).toBeNull();
  });

  it('should ignore tombstones from legacy plaintext manifests during migration', async () => {
    const adapter = new MemoryAdapter();
    const store = await makeUnlockedStore();
    const syncStore = Object.assign(store, { getVaultId: () => 'test-vault-id' });
    const { mek, syncSalt } = await ensureMek();

    const id = store.getState().addItem({
      type: 'credential',
      name: 'Local Item',
      tags: [],
      favorite: false,
      username: 'u',
      password: 'p',
    });

    const legacyManifest: SyncManifest = {
      version: 2,
      lastModified: new Date().toISOString(),
      items: {},
      tombstones: {
        [id]: { deletedAt: '9999-01-01T00:00:00.000Z' },
      },
    };
    adapter.setLegacyManifest(legacyManifest);
    const deleteItemSpy = vi.spyOn(adapter, 'deleteItem');

    const engine = new SyncEngine({
      adapter,
      store: syncStore,
      mek,
      syncSalt,
      vaultHeaderBytes: TEST_HEADER_BYTES,
      argon2Params: TEST_PARAMS,
    });
    const result = await engine.sync();

    expect(result.deleted).toBe(0);
    expect(deleteItemSpy).not.toHaveBeenCalledWith(id);
    expect(store.getState().items.map((item) => item.id)).toContain(id);

    const vaultBlob = await adapter.readVaultBlob();
    expect(vaultBlob).not.toBeNull();
    const decoded = decryptVaultBlob(vaultBlob!, mek);
    expect(decoded.manifest.items).toHaveProperty(id);
    expect(decoded.manifest.tombstones).not.toHaveProperty(id);
    expect(await adapter.readLegacyManifest()).toBeNull();
  });

  it('should skip malformed tombstone IDs from remote manifest', async () => {
    const adapter = new MemoryAdapter();
    const store = await makeUnlockedStore();
    const syncStore = Object.assign(store, { getVaultId: () => 'test-vault-id' });
    const opts = await makeSyncEngineOptions(adapter, syncStore);
    const engine = new SyncEngine(opts);
    const { mek, syncSalt } = await ensureMek();

    // Write a manifest with a malicious tombstone ID
    const manifest: SyncManifest = {
      version: 2,
      lastModified: new Date().toISOString(),
      items: {},
      tombstones: {
        '../../../config': { deletedAt: new Date().toISOString() },
      },
    };
    const blob = encryptVaultBlob(manifest, TEST_HEADER_BYTES, mek, syncSalt, TEST_PARAMS);
    await adapter.writeVaultBlob(blob);

    const deleteItemSpy = vi.spyOn(adapter, 'deleteItem');
    await engine.sync();

    // The traversal ID should have been skipped
    const deletedIds = deleteItemSpy.mock.calls.map((c) => c[0]);
    expect(deletedIds).not.toContain('../../../config');
  });
});
