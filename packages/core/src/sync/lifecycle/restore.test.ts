import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { Argon2Params } from '../../crypto/constants.js';
import { createVaultHeader, serializeVaultHeader } from '../../crypto/vault-header.js';
import { generateRecoveryKey } from '../../crypto/recovery.js';
import { encrypt } from '../../crypto/encryption.js';
import type { SyncManifest } from '../core/types.js';
import { MemoryAdapter } from '../adapters/memory-adapter.js';
import { encryptVaultBlob, PREAMBLE_SIZE } from '../blob/vault-blob.js';
import { generateSyncSalt, deriveMEK } from '../blob/mek.js';
import { restoreFromCloud } from './restore.js';
import type { RestoreFromCloudResult } from './restore.js';
import { hashEncryptedItem } from '../core/item-hash.js';

// Capture every MEK restoreFromCloud derives so tests can assert it was zeroed
// on every exit path (the real deriveMEK still runs).
const derivedMeks = vi.hoisted(() => [] as Uint8Array[]);
vi.mock('../blob/mek.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../blob/mek.js')>();
  return {
    ...actual,
    deriveMEK: async (...args: Parameters<typeof actual.deriveMEK>) => {
      const mek = await actual.deriveMEK(...args);
      derivedMeks.push(mek);
      return mek;
    },
  };
});

// restoreFromCloud validates the preamble and header params, so use the
// shipped preset (= the Argon2 floor in crypto/argon2-params.ts).
const TEST_PARAMS: Argon2Params = { t: 2, m: 19_456, p: 1, dkLen: 32 };
const TEST_PASSWORD = 'test-master-password';

// Argon2 at the shipped preset is slow in pure JS: share one vault and one
// sync MEK across the file (all tests use the same password and params).
let sharedVault: ReturnType<typeof createVaultHeader> | null = null;
function vault(): ReturnType<typeof createVaultHeader> {
  sharedVault ??= createVaultHeader(TEST_PASSWORD, generateRecoveryKey().raw, TEST_PARAMS);
  return sharedVault;
}
let sharedMek: Promise<{ syncSalt: Uint8Array; mek: Uint8Array }> | null = null;
function syncMek(): Promise<{ syncSalt: Uint8Array; mek: Uint8Array }> {
  sharedMek ??= (async () => {
    const syncSalt = generateSyncSalt();
    return { syncSalt, mek: await deriveMEK(TEST_PASSWORD, syncSalt, TEST_PARAMS) };
  })();
  return sharedMek;
}

/**
 * Helper: set up a MemoryAdapter with a valid encrypted vault blob and items.
 */
async function setupAdapter(itemIds: string[] = ['item-1', 'item-2']) {
  const adapter = new MemoryAdapter();

  // Create vault header
  const { header, dek } = await vault();
  const headerBytes = serializeVaultHeader(header);

  const manifest: SyncManifest = {
    version: 2,
    lastModified: new Date().toISOString(),
    items: {},
  };

  // Write encrypted items (just encrypt some dummy data with the DEK)
  for (const id of itemIds) {
    const plaintext = new TextEncoder().encode(JSON.stringify({ id, secret: `secret-${id}` }));
    const encrypted = encrypt(plaintext, dek);
    await adapter.writeItem(id, encrypted);
    manifest.items[id] = {
      updatedAt: new Date().toISOString(),
      hash: hashEncryptedItem(encrypted),
    };
  }

  // Derive MEK and encrypt vault blob
  const { syncSalt, mek } = await syncMek();
  const blobData = encryptVaultBlob(manifest, headerBytes, mek, syncSalt, TEST_PARAMS);
  await adapter.writeVaultBlob(blobData);

  return { adapter, header, dek, syncSalt, mek };
}

describe('restoreFromCloud', () => {
  beforeEach(() => {
    derivedMeks.length = 0;
  });

  /** The MEK derived by the restoreFromCloud call under test, if any. */
  function restoreMek(): Uint8Array {
    expect(derivedMeks).toHaveLength(1);
    return derivedMeks[0]!;
  }

  it('restores successfully with correct password', async () => {
    const { adapter } = await setupAdapter();

    const result: RestoreFromCloudResult = await restoreFromCloud(adapter, TEST_PASSWORD);

    expect(result.header).toBeDefined();
    expect(result.header.version).toBe(2);
    expect(result.header.vaultId).toBeDefined();
    expect(result.encryptedItems).toHaveLength(2);
    expect(result.itemIds).toEqual(['item-1', 'item-2']);
    expect(result.itemCount).toBe(2);
    expect(result.syncSalt).toBeInstanceOf(Uint8Array);
    expect(result.syncSalt.length).toBe(16);
    expect(result.argon2Params).toEqual(TEST_PARAMS);
  });

  it('throws on empty remote', async () => {
    const adapter = new MemoryAdapter();

    await expect(restoreFromCloud(adapter, TEST_PASSWORD)).rejects.toThrow(
      'No vault data found on remote',
    );
  });

  it('throws on wrong password', async () => {
    const { adapter } = await setupAdapter();

    await expect(restoreFromCloud(adapter, 'wrong-password')).rejects.toThrow(
      'Incorrect master password or incompatible vault',
    );
  });

  it('zeroes MEK on decrypt failure', async () => {
    const { adapter } = await setupAdapter();
    derivedMeks.length = 0;

    await expect(restoreFromCloud(adapter, 'wrong-password')).rejects.toThrow(
      'Incorrect master password or incompatible vault',
    );
    expect(restoreMek().every((b) => b === 0)).toBe(true);
  });

  it('zeroes MEK on success', async () => {
    const { adapter } = await setupAdapter();
    derivedMeks.length = 0;

    await restoreFromCloud(adapter, TEST_PASSWORD);
    expect(restoreMek().every((b) => b === 0)).toBe(true);
  });

  it.each([
    ['m = 0', { m: 0 }, 'Argon2 m (memory KiB) must be 19456-262144, got 0'],
    [
      'm = 2^32 - 1',
      { m: 0xffff_ffff },
      'Argon2 m (memory KiB) must be 19456-262144, got 4294967295',
    ],
  ])(
    'rejects a blob whose embedded header has out-of-range params (%s) and zeroes the MEK',
    async (_label, override, expected) => {
      // The blob decrypts under the MEK, but the vault header inside it carries
      // Argon2 params that deserializeVaultHeader rejects.
      const adapter = new MemoryAdapter();
      const { header } = await vault();
      const badHeaderBytes = serializeVaultHeader({
        ...header,
        argon2Params: { ...header.argon2Params, ...override },
      });
      const manifest: SyncManifest = {
        version: 2,
        lastModified: new Date().toISOString(),
        items: {},
      };
      const { syncSalt, mek } = await syncMek();
      await adapter.writeVaultBlob(
        encryptVaultBlob(manifest, badHeaderBytes, mek, syncSalt, TEST_PARAMS),
      );
      derivedMeks.length = 0;

      await expect(restoreFromCloud(adapter, TEST_PASSWORD)).rejects.toThrow(expected);
      expect(restoreMek().every((b) => b === 0)).toBe(true);
    },
  );

  it('validates argon2 params from preamble', async () => {
    const adapter = new MemoryAdapter();

    // Create a blob with invalid params (m too low) by writing raw bytes
    const syncSalt = generateSyncSalt();
    const badParams: Argon2Params = { t: 2, m: 8192, p: 1, dkLen: 32 }; // m < 19456

    // Build a fake preamble with bad params
    const preamble = new Uint8Array(PREAMBLE_SIZE);
    preamble.set(syncSalt, 0);
    const view = new DataView(preamble.buffer, preamble.byteOffset, preamble.byteLength);
    view.setUint32(16, badParams.t, true);
    view.setUint32(20, badParams.m, true);
    view.setUint32(24, badParams.p, true);
    view.setUint32(28, badParams.dkLen, true);

    // Append some dummy ciphertext so blob is long enough
    const fakeBlob = new Uint8Array(PREAMBLE_SIZE + 64);
    fakeBlob.set(preamble, 0);
    await adapter.writeVaultBlob(fakeBlob);

    await expect(restoreFromCloud(adapter, TEST_PASSWORD)).rejects.toThrow(
      'Argon2 m (memory KiB) must be 19456-262144, got 8192',
    );
  });

  it('throws when a manifest item is missing from remote storage', async () => {
    // Setup adapter but with items in manifest that don't exist on the adapter
    const adapter = new MemoryAdapter();

    const { header } = await vault();
    const headerBytes = serializeVaultHeader(header);

    const { syncSalt, mek } = await syncMek();

    // Only write one item
    const plaintext = new TextEncoder().encode('data');
    const encrypted = encrypt(plaintext, new Uint8Array(32).fill(1));
    await adapter.writeItem('existing-item', encrypted);

    const manifest: SyncManifest = {
      version: 2,
      lastModified: new Date().toISOString(),
      items: {
        'existing-item': {
          updatedAt: new Date().toISOString(),
          hash: hashEncryptedItem(encrypted),
        },
        'missing-item': { updatedAt: new Date().toISOString(), hash: 'hash2' },
      },
    };
    const blobData = encryptVaultBlob(manifest, headerBytes, mek, syncSalt, TEST_PARAMS);
    await adapter.writeVaultBlob(blobData);

    await expect(restoreFromCloud(adapter, TEST_PASSWORD)).rejects.toThrow(
      'Remote item missing for missing-item',
    );
  });

  it('throws when an encrypted blob hash does not match the manifest', async () => {
    const adapter = new MemoryAdapter();

    const { header, dek } = await vault();
    const headerBytes = serializeVaultHeader(header);

    const good = encrypt(new TextEncoder().encode('good'), dek);
    const swapped = encrypt(new TextEncoder().encode('swapped'), dek);
    await adapter.writeItem('good-item', good);
    await adapter.writeItem('swapped-item', swapped);

    const manifest: SyncManifest = {
      version: 2,
      lastModified: new Date().toISOString(),
      items: {
        'good-item': { updatedAt: new Date().toISOString(), hash: hashEncryptedItem(good) },
        'swapped-item': {
          updatedAt: new Date().toISOString(),
          hash: hashEncryptedItem(good),
        },
      },
    };

    const { syncSalt, mek } = await syncMek();
    const blobData = encryptVaultBlob(manifest, headerBytes, mek, syncSalt, TEST_PARAMS);
    await adapter.writeVaultBlob(blobData);

    await expect(restoreFromCloud(adapter, TEST_PASSWORD)).rejects.toThrow(
      'Remote item integrity check failed for swapped-item',
    );
  });

  it('fires onProgress with downloading phase for each item', async () => {
    const ids = ['a', 'b', 'c', 'd'];
    const { adapter } = await setupAdapter(ids);
    const calls: { phase: string; completed: number; total: number }[] = [];

    await restoreFromCloud(adapter, TEST_PASSWORD, (event) => {
      calls.push({ ...event });
    });

    const downloadCalls = calls.filter((c) => c.phase === 'downloading');
    expect(downloadCalls).toHaveLength(4);
    expect(downloadCalls[downloadCalls.length - 1]).toEqual({
      phase: 'downloading',
      completed: 4,
      total: 4,
    });
  });

  it('works without onProgress (no regression)', async () => {
    const { adapter } = await setupAdapter();
    const result = await restoreFromCloud(adapter, TEST_PASSWORD);
    expect(result.encryptedItems).toHaveLength(2);
  });
});
