/**
 * PIN-based DEK wrapping for quick unlock.
 *
 * Extracts the PIN→KEK→DEK wrapping pattern from the browser extension
 * into a shared, platform-agnostic module.
 *
 * The PIN is stretched via Argon2id to produce a KEK, which wraps the DEK
 * with XChaCha20-Poly1305. Attempt tracking and storage are the caller's
 * responsibility.
 *
 * Security: a PIN has very little entropy (new PINs are 6–8 digits, about
 * 20–26 bits; legacy PINs may be 4 digits, about 13 bits). The Argon2id cost
 * only slows guessing down: anyone holding a copy of the wrapped DEK and salt
 * can try every PIN offline, and the Poly1305 tag tells them when a guess is
 * right. The attempt lockout (MAX_PIN_ATTEMPTS) is a UI control that only
 * limits guesses made through the app; it does nothing against an offline
 * attack. What actually protects the PinData is where the platform keeps it:
 * memory only (extension `storage.session`) or an OS keystore that keeps it
 * off other processes and backups.
 */

import { deriveKEK, encrypt, decrypt, ARGON2_PRESETS, SALT_SIZE } from '../crypto/index.js';
import { validatePin, validatePinForUnlock } from './pin-validation.js';

/** PIN data stored by the platform's storage layer. */
export interface PinData {
  /** DEK encrypted with PIN-derived KEK (XChaCha20-Poly1305 ciphertext). */
  wrappedDEK: Uint8Array;
  /** Random salt used for the Argon2id KDF. */
  salt: Uint8Array;
}

/**
 * Maximum PIN attempts through the app's UI before the platform wipes its
 * PinData and requires the master password. Not a defence against offline
 * guessing (see the module comment).
 */
export const MAX_PIN_ATTEMPTS = 5;

/**
 * Set up PIN-based quick unlock by wrapping the DEK.
 *
 * @param pin - The user's chosen PIN (must pass validatePin: 6–8 digits, not trivial).
 * @param dek - The 32-byte DEK to protect. Not zeroed by this function.
 * @returns PinData containing the wrapped DEK and KDF salt.
 */
export async function setupPin(pin: string, dek: Uint8Array): Promise<PinData> {
  const validation = validatePin(pin);
  if (!validation.valid) {
    throw new Error(`Invalid PIN: ${validation.error}`);
  }
  const salt = crypto.getRandomValues(new Uint8Array(SALT_SIZE));
  const kek = await deriveKEK(pin, salt, ARGON2_PRESETS.pin);
  const wrappedDEK = encrypt(dek, kek);
  return { wrappedDEK, salt };
}

/**
 * Attempt to unwrap a DEK using a PIN.
 *
 * PINs set up before the 6-digit minimum (4–8 digits) are still accepted here.
 *
 * @param pin - The PIN to try.
 * @param pinData - The stored PinData from setupPin.
 * @returns The 32-byte DEK on success, or null if the PIN is wrong.
 */
export async function unwrapDekWithPin(pin: string, pinData: PinData): Promise<Uint8Array | null> {
  // Input that can never be a PIN is a wrong PIN; skip the Argon2id run.
  if (!validatePinForUnlock(pin).valid) return null;
  try {
    const kek = await deriveKEK(pin, pinData.salt, ARGON2_PRESETS.pin);
    return decrypt(pinData.wrappedDEK, kek);
  } catch {
    // Decryption failure = wrong PIN (auth tag mismatch)
    return null;
  }
}
