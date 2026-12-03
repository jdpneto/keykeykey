import { sha256 } from '@noble/hashes/sha2.js';
import { toBase64 } from '@keykeykey/core/utils';

/**
 * 8-byte prefix of SHA-256(dek), base64-encoded. Used as a cheap identity
 * check for "is the DEK I just unwrapped the same DEK that's encrypting the
 * items on disk?".
 *
 * Stored alongside PIN-wrapped and biometric-wrapped DEKs. On every
 * master-password unlock in the main app we compare the stored fingerprint
 * against the current DEK and auto-clear the stale wrapping — so the
 * credential-provider appex never hits a DEK mismatch in the first place.
 *
 * 64-bit collision resistance is plenty for identity comparison. This is NOT
 * a confidentiality measure, and it does not need one: the DEK is 256 random
 * bits, so 64 bits of its hash give an attacker nothing to search with.
 *
 * The fingerprint is NOT always protected like the DEK it describes:
 * - PIN: stored inside `pin_data` next to the PIN-wrapped DEK, so it shares
 *   that item's protection (shared keychain group, device-only on iOS).
 * - Biometric: stored in the separate `biometric_dek_fingerprint` item, which
 *   has no biometric ACL (it must be readable without a Face ID prompt),
 *   unlike `biometric_dek` (`.biometryCurrentSet` ACL). It is written without
 *   an explicit access group, so it lands in the first entitled keychain
 *   group: the shared group on paid-team builds (readable by the AutoFill
 *   extension, which is harmless because the fingerprint is not secret), the
 *   app's own group otherwise. It is device-only on iOS, like the biometric
 *   DEK.
 */
export function dekFingerprint(dek: Uint8Array): string {
  const full = sha256(dek);
  return toBase64(full.slice(0, 8));
}
