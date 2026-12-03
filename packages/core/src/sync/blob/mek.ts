/**
 * Sync MEK (Manifest Encryption Key) derivation and related utilities.
 */

import { randomBytes } from '@noble/hashes/utils.js';
import { deriveKEK } from '../../crypto/kdf.js';
import { SALT_SIZE } from '../../crypto/constants.js';
import type { Argon2Params } from '../../crypto/constants.js';

// ---------------------------------------------------------------------------
// Salt generation
// ---------------------------------------------------------------------------

/** Generate a random 16-byte sync salt. */
export function generateSyncSalt(): Uint8Array {
  return randomBytes(SALT_SIZE);
}

// ---------------------------------------------------------------------------
// MEK derivation
// ---------------------------------------------------------------------------

/**
 * Derive a 32-byte Manifest Encryption Key from the master password and sync salt.
 * Delegates to the existing `deriveKEK` (Argon2id).
 */
export async function deriveMEK(
  masterPassword: string,
  syncSalt: Uint8Array,
  params: Argon2Params,
): Promise<Uint8Array> {
  return deriveKEK(masterPassword, syncSalt, params);
}

// ---------------------------------------------------------------------------
// Param validation
// ---------------------------------------------------------------------------

/**
 * Re-exported from the crypto module so the sync preamble, the vault header
 * and encrypted backups share one Argon2id bounds policy.
 */
export { validateArgon2Params } from '../../crypto/argon2-params.js';
