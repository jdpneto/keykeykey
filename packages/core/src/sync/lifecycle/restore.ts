/**
 * Restore a vault from a cloud sync adapter.
 *
 * Downloads the encrypted vault blob, derives the MEK from the master password,
 * decrypts the blob, deserializes the vault header, and downloads all encrypted items.
 * {@link decryptRemoteItems} then decrypts and validates every item; callers must
 * run it to completion *before* replacing any local data.
 */

import type { Argon2Params } from '../../crypto/constants.js';
import type { VaultHeader } from '../../crypto/vault-header.js';
import { deserializeVaultHeader } from '../../crypto/vault-header.js';
import { fromBase64 } from '../../utils/base64.js';
import type { ISyncAdapter } from '../core/types.js';
import { hashEncryptedItem } from '../core/item-hash.js';
import type { VaultBlob } from '../blob/vault-blob.js';
import { readPreambleFromBlob, decryptVaultBlob } from '../blob/vault-blob.js';
import { validateArgon2Params, deriveMEK } from '../blob/mek.js';
import { pMap } from '../../utils/concurrency.js';
import { decrypt } from '../../crypto/encryption.js';
import { VaultItemSchema } from '../../models/vault-item.js';
import type { VaultItem } from '../../models/vault-item.js';

export interface RestoreProgressEvent {
  phase: 'downloading' | 'importing';
  completed: number;
  total: number;
}

export interface RestoreFromCloudResult {
  header: VaultHeader;
  /** Manifest ids, index-aligned with {@link encryptedItems}. */
  itemIds: string[];
  encryptedItems: Uint8Array[];
  itemCount: number;
  syncSalt: Uint8Array;
  argon2Params: Argon2Params;
}

export async function restoreFromCloud(
  adapter: ISyncAdapter,
  masterPassword: string,
  onProgress?: (event: RestoreProgressEvent) => void,
): Promise<RestoreFromCloudResult> {
  // 1. Download vault blob
  const raw = await adapter.readVaultBlob();
  if (!raw) throw new Error('No vault data found on remote');

  // 2. Read preamble (salt + params)
  const { syncSalt, argon2Params } = readPreambleFromBlob(raw);
  validateArgon2Params(argon2Params);

  // 3. Derive MEK
  const mek = await deriveMEK(masterPassword, syncSalt, argon2Params);

  // Steps 4-6 can each throw (wrong password, malformed header, out-of-range
  // header Argon2 params, missing/tampered items): zero the MEK on every exit.
  try {
    // 4. Decrypt vault blob
    let blob: VaultBlob;
    try {
      blob = decryptVaultBlob(raw, mek);
    } catch {
      throw new Error('Incorrect master password or incompatible vault');
    }

    // 5. Deserialize vault header (also bounds-checks its Argon2 params)
    const header = deserializeVaultHeader(fromBase64(blob.vaultHeader));

    // 6. Download all encrypted items (concurrent, capped to avoid rate limits).
    // Index-aligned with itemIds: a missing or hash-mismatched item throws.
    const itemIds = Object.keys(blob.manifest.items);
    const encryptedItems = await pMap(
      itemIds,
      async (id) => {
        const data = await adapter.readItem(id);
        if (!data) throw new Error(`Remote item missing for ${id}`);
        const expectedHash = blob.manifest.items[id]?.hash;
        if (!expectedHash || hashEncryptedItem(data) !== expectedHash) {
          throw new Error(`Remote item integrity check failed for ${id}`);
        }
        return data;
      },
      5,
      onProgress
        ? (completed, total) => onProgress({ phase: 'downloading', completed, total })
        : undefined,
    );

    return { header, itemIds, encryptedItems, itemCount: itemIds.length, syncSalt, argon2Params };
  } finally {
    mek.fill(0);
  }
}

/** A remote item that decrypted, parsed and matched its manifest entry. */
export interface DecryptedRemoteItem {
  item: VaultItem;
  /** The original ciphertext — persist this, don't re-encrypt. */
  encrypted: Uint8Array;
}

/**
 * Decrypt and validate *every* item returned by {@link restoreFromCloud}.
 *
 * All-or-nothing: throws on the first item that fails to decrypt, parse,
 * pass {@link VaultItemSchema}, or whose authenticated `id` differs from the
 * manifest key it was stored under (a swapped or duplicated entry). Callers
 * replacing local data must await this before deleting anything, so a single
 * corrupt or schema-drifted remote item can't leave the user with an empty vault.
 *
 * @param dek - The remote vault's DEK (from unlocking `result.header`)
 */
export async function decryptRemoteItems(
  result: Pick<RestoreFromCloudResult, 'itemIds' | 'encryptedItems'>,
  dek: Uint8Array,
): Promise<DecryptedRemoteItem[]> {
  const decoder = new TextDecoder();
  return pMap(result.encryptedItems, async (encrypted, index) => {
    const id = result.itemIds[index];
    const fail = (reason: string) =>
      new Error(`Remote item ${id} could not be decrypted or validated: ${reason}`);
    let plaintext: Uint8Array;
    try {
      plaintext = decrypt(encrypted, dek);
    } catch {
      throw fail('decryption failed');
    }
    let json: unknown;
    try {
      json = JSON.parse(decoder.decode(plaintext));
    } catch {
      throw fail('invalid JSON');
    }
    const parsed = VaultItemSchema.safeParse(json);
    if (!parsed.success) throw fail('schema validation failed');
    const item = parsed.data;
    if (item.id !== id) {
      throw new Error(`Remote item ${id} does not match its manifest entry`);
    }
    return { item, encrypted };
  });
}

// ---------------------------------------------------------------------------
// Cloud conflict detection (merged from check-cloud-conflict.ts)
// ---------------------------------------------------------------------------

export interface CloudConflictResult {
  hasConflict: boolean;
  remoteVaultId?: string;
  /** True when the check could not be performed (e.g. no MEK or decrypt failure). */
  inconclusive?: boolean;
}

export async function checkCloudConflict(
  adapter: ISyncAdapter,
  localVaultId: string,
  mek?: Uint8Array,
): Promise<CloudConflictResult> {
  const raw = await adapter.readVaultBlob();
  if (!raw) return { hasConflict: false };

  if (!mek) return { hasConflict: false, inconclusive: true };

  try {
    const decoded = decryptVaultBlob(raw, mek);
    if (!decoded.manifest.vaultId) return { hasConflict: false };
    if (decoded.manifest.vaultId === localVaultId) return { hasConflict: false };
    return { hasConflict: true, remoteVaultId: decoded.manifest.vaultId };
  } catch {
    return { hasConflict: false, inconclusive: true };
  }
}
