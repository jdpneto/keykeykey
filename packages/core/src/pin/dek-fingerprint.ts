/**
 * Short, non-secret identity of a DEK: base64 of the first 8 bytes of
 * SHA-256(dek). Same format as the mobile app's `dekFingerprint`.
 *
 * Quick-unlock wrappings (PIN, biometric) store it next to the wrapped DEK so
 * the platform can tell when the vault's DEK has changed under them (a synced
 * vault replaced the local one) and drop the stale wrapping instead of
 * unlocking with a DEK that no longer matches the vault.
 *
 * 64 bits is plenty for an identity check and gives nothing to search with:
 * the DEK itself is 256 random bits.
 */

import { sha256 } from '@noble/hashes/sha2.js';
import { toBase64 } from '../utils/base64.js';

export function dekFingerprint(dek: Uint8Array): string {
  return toBase64(sha256(dek).slice(0, 8));
}
