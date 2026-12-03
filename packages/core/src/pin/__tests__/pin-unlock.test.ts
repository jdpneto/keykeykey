import { describe, it, expect } from 'vitest';
import { setupPin, unwrapDekWithPin, MAX_PIN_ATTEMPTS } from '../pin-unlock.js';
import type { PinData } from '../pin-unlock.js';
import { ARGON2_PRESETS, SALT_SIZE } from '../../crypto/constants.js';
import { deriveKEK } from '../../crypto/kdf.js';
import { encrypt } from '../../crypto/encryption.js';

/**
 * Wrap a DEK the way setupPin did before the 6-digit minimum, so the tests
 * can prove PINs set up under the old 4-8 digit rule still unlock.
 */
async function legacyWrap(pin: string, dek: Uint8Array): Promise<PinData> {
  const salt = crypto.getRandomValues(new Uint8Array(SALT_SIZE));
  const kek = await deriveKEK(pin, salt, ARGON2_PRESETS.pin);
  return { wrappedDEK: encrypt(dek, kek), salt };
}

describe('PIN DEK wrapping', () => {
  const testDek = new Uint8Array(32);
  testDek.fill(0xab);

  it('round-trips wrap and unwrap with correct PIN', { timeout: 30_000 }, async () => {
    const pinData = await setupPin('482917', testDek);
    expect(pinData.wrappedDEK).toBeInstanceOf(Uint8Array);
    expect(pinData.salt).toBeInstanceOf(Uint8Array);
    expect(pinData.salt.length).toBe(16);

    const recovered = await unwrapDekWithPin('482917', pinData);
    expect(recovered).toEqual(testDek);
  });

  it('returns null for wrong PIN', { timeout: 30_000 }, async () => {
    const pinData = await setupPin('482917', testDek);
    const result = await unwrapDekWithPin('999990', pinData);
    expect(result).toBeNull();
  });

  it('produces different wrapped DEKs for different PINs', { timeout: 30_000 }, async () => {
    const result1 = await setupPin('482917', testDek);
    const result2 = await setupPin('753102', testDek);
    expect(result1.wrappedDEK).not.toEqual(result2.wrappedDEK);
  });

  it(
    'produces different wrapped DEKs for same PIN (different salts)',
    { timeout: 30_000 },
    async () => {
      const result1 = await setupPin('482917', testDek);
      const result2 = await setupPin('482917', testDek);
      expect(result1.salt).not.toEqual(result2.salt);
      expect(result1.wrappedDEK).not.toEqual(result2.wrappedDEK);
    },
  );

  it('does not mutate the input DEK', { timeout: 30_000 }, async () => {
    const dek = new Uint8Array(32);
    dek.fill(0xcd);
    const original = new Uint8Array(dek);
    await setupPin('482917', dek);
    expect(dek).toEqual(original);
  });

  it('exports MAX_PIN_ATTEMPTS as 5', () => {
    expect(MAX_PIN_ATTEMPTS).toBe(5);
  });

  it('rejects invalid PIN in setupPin', async () => {
    const dek = new Uint8Array(32);
    await expect(setupPin('123456', dek)).rejects.toThrow(/sequential/i);
  });

  it('rejects too-short PIN in setupPin', async () => {
    const dek = new Uint8Array(32);
    await expect(setupPin('12', dek)).rejects.toThrow(/Invalid PIN/);
  });

  it('rejects a 4-digit PIN in setupPin (new PINs need 6-8 digits)', async () => {
    const dek = new Uint8Array(32);
    await expect(setupPin('4829', dek)).rejects.toThrow(/6.*8 digits/);
  });

  it('still unwraps a DEK wrapped with a legacy 4-digit PIN', { timeout: 30_000 }, async () => {
    const pinData = await legacyWrap('4829', testDek);
    expect(await unwrapDekWithPin('4829', pinData)).toEqual(testDek);
  });

  it('still unwraps a DEK wrapped with a legacy 5-digit PIN', { timeout: 30_000 }, async () => {
    const pinData = await legacyWrap('48291', testDek);
    expect(await unwrapDekWithPin('48291', pinData)).toEqual(testDek);
  });

  it('returns null without running the KDF for input that cannot be a PIN', async () => {
    const pinData = await legacyWrap('4829', testDek);
    expect(await unwrapDekWithPin('', pinData)).toBeNull();
    expect(await unwrapDekWithPin('123', pinData)).toBeNull();
    expect(await unwrapDekWithPin('123456789', pinData)).toBeNull();
    expect(await unwrapDekWithPin('48a9', pinData)).toBeNull();
  });

  it('pin preset matches browser preset (migration compatibility)', () => {
    // The extension was migrated from ARGON2_PRESETS.browser to ARGON2_PRESETS.pin.
    // If these diverge, existing extension users' wrapped DEKs will fail to unwrap.
    expect(ARGON2_PRESETS.pin).toEqual(ARGON2_PRESETS.browser);
  });
});
