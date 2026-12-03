/**
 * PIN format validation for quick-unlock.
 *
 * Two rule sets:
 *
 * - `validatePin` gates a NEW PIN (setup or change):
 *   - 6–8 numeric digits
 *   - no all-same digits (e.g., 111111, 000000)
 *   - no fully sequential ascending or descending run (e.g., 123456, 654321)
 *
 * - `validatePinForUnlock` gates an unlock attempt. PINs set up before the
 *   6-digit minimum (4–8 digits) persist in the OS keystores on desktop and
 *   mobile and must keep unlocking, so it only checks the 4–8 digit format.
 *
 * A PIN has very little entropy (6 digits ≈ 20 bits). Length raises the cost of
 * an offline guess against a stolen wrapped DEK, but the real control is
 * keeping that blob off disk or behind an OS-enforced keystore; the attempt
 * counter only limits guesses made through the app's own UI.
 */

/** Minimum length of a new PIN. */
export const PIN_MIN_LENGTH = 6;
/** Maximum PIN length (new and existing PINs). */
export const PIN_MAX_LENGTH = 8;
/** Shortest PIN that older releases let users set up; still accepted at unlock. */
export const LEGACY_PIN_MIN_LENGTH = 4;

const NEW_PIN_FORMAT = new RegExp(`^\\d{${PIN_MIN_LENGTH},${PIN_MAX_LENGTH}}$`);
const UNLOCK_PIN_FORMAT = new RegExp(`^\\d{${LEGACY_PIN_MIN_LENGTH},${PIN_MAX_LENGTH}}$`);

export type PinValidationResult = { valid: boolean; error?: string };

/** Validate a NEW PIN (setup or change). */
export function validatePin(pin: string): PinValidationResult {
  if (!NEW_PIN_FORMAT.test(pin)) {
    return { valid: false, error: `PIN must be ${PIN_MIN_LENGTH}–${PIN_MAX_LENGTH} digits` };
  }

  // All-same digits
  if (new Set(pin).size === 1) {
    return { valid: false, error: 'PIN must not be all repeated digits' };
  }

  // Sequential check: every consecutive pair differs by exactly +1 or -1
  let ascending = true;
  let descending = true;
  for (let i = 1; i < pin.length; i++) {
    const diff = pin.charCodeAt(i) - pin.charCodeAt(i - 1);
    if (diff !== 1) ascending = false;
    if (diff !== -1) descending = false;
  }
  if (ascending || descending) {
    return { valid: false, error: 'PIN must not be sequential digits' };
  }

  return { valid: true };
}

/**
 * Validate the format of a PIN typed at unlock time. Accepts any 4–8 digit PIN
 * so PINs created under the old 4-digit minimum keep working.
 */
export function validatePinForUnlock(pin: string): PinValidationResult {
  if (!UNLOCK_PIN_FORMAT.test(pin)) {
    return {
      valid: false,
      error: `PIN must be ${LEGACY_PIN_MIN_LENGTH}–${PIN_MAX_LENGTH} digits`,
    };
  }
  return { valid: true };
}
