import { describe, it, expect } from 'vitest';
import {
  validatePin,
  validatePinForUnlock,
  PIN_MIN_LENGTH,
  PIN_MAX_LENGTH,
  LEGACY_PIN_MIN_LENGTH,
} from '../pin-validation.js';

describe('PIN length constants', () => {
  it('new PINs are 6–8 digits; legacy PINs may be as short as 4', () => {
    expect(PIN_MIN_LENGTH).toBe(6);
    expect(PIN_MAX_LENGTH).toBe(8);
    expect(LEGACY_PIN_MIN_LENGTH).toBe(4);
  });
});

describe('validatePin (new PIN setup / change)', () => {
  it('accepts valid 6-digit PIN', () => {
    expect(validatePin('482917')).toEqual({ valid: true });
  });

  it('accepts valid 7-digit PIN', () => {
    expect(validatePin('4829173')).toEqual({ valid: true });
  });

  it('accepts valid 8-digit PIN', () => {
    expect(validatePin('48291735')).toEqual({ valid: true });
  });

  it('rejects empty string', () => {
    const result = validatePin('');
    expect(result.valid).toBe(false);
    expect(result.error).toBeDefined();
  });

  it('rejects a 4-digit PIN for new setups', () => {
    const result = validatePin('4829');
    expect(result.valid).toBe(false);
    expect(result.error).toMatch(/6.*8/);
  });

  it('rejects a 5-digit PIN for new setups', () => {
    const result = validatePin('48291');
    expect(result.valid).toBe(false);
    expect(result.error).toMatch(/6.*8/);
  });

  it('rejects PIN shorter than 4 digits', () => {
    const result = validatePin('123');
    expect(result.valid).toBe(false);
    expect(result.error).toMatch(/6.*8/);
  });

  it('rejects PIN longer than 8 digits', () => {
    const result = validatePin('123456789');
    expect(result.valid).toBe(false);
    expect(result.error).toMatch(/6.*8/);
  });

  it('rejects non-numeric characters', () => {
    const result = validatePin('12ab56');
    expect(result.valid).toBe(false);
    expect(result.error).toMatch(/digits/i);
  });

  it('rejects all-same digits: 111111', () => {
    const result = validatePin('111111');
    expect(result.valid).toBe(false);
    expect(result.error).toMatch(/repeated/i);
  });

  it('rejects all-same digits: 000000', () => {
    const result = validatePin('000000');
    expect(result.valid).toBe(false);
    expect(result.error).toMatch(/repeated/i);
  });

  it('rejects ascending sequential: 123456', () => {
    const result = validatePin('123456');
    expect(result.valid).toBe(false);
    expect(result.error).toMatch(/sequential/i);
  });

  it('rejects descending sequential: 654321', () => {
    const result = validatePin('654321');
    expect(result.valid).toBe(false);
    expect(result.error).toMatch(/sequential/i);
  });

  it('rejects longer ascending sequential: 12345678', () => {
    const result = validatePin('12345678');
    expect(result.valid).toBe(false);
    expect(result.error).toMatch(/sequential/i);
  });

  it('rejects ascending from mid-range: 345678', () => {
    const result = validatePin('345678');
    expect(result.valid).toBe(false);
    expect(result.error).toMatch(/sequential/i);
  });

  it('accepts non-sequential non-repeated: 135790', () => {
    expect(validatePin('135790')).toEqual({ valid: true });
  });

  it('accepts PIN with some repeated digits: 112131', () => {
    expect(validatePin('112131')).toEqual({ valid: true });
  });
});

describe('validatePinForUnlock (existing PINs, any length set up before the 6-digit minimum)', () => {
  it('accepts a legacy 4-digit PIN', () => {
    expect(validatePinForUnlock('4829')).toEqual({ valid: true });
  });

  it('accepts a legacy 5-digit PIN', () => {
    expect(validatePinForUnlock('48291')).toEqual({ valid: true });
  });

  it('accepts 6- and 8-digit PINs', () => {
    expect(validatePinForUnlock('482917')).toEqual({ valid: true });
    expect(validatePinForUnlock('48291735')).toEqual({ valid: true });
  });

  it('does not apply the weak-pattern rules (they only gate new PINs)', () => {
    // A PIN that was accepted when it was set must keep unlocking even if the
    // setup rules are tightened later.
    expect(validatePinForUnlock('1234')).toEqual({ valid: true });
  });

  it('rejects fewer than 4 digits', () => {
    const result = validatePinForUnlock('123');
    expect(result.valid).toBe(false);
    expect(result.error).toMatch(/4.*8/);
  });

  it('rejects more than 8 digits', () => {
    const result = validatePinForUnlock('123456789');
    expect(result.valid).toBe(false);
    expect(result.error).toMatch(/4.*8/);
  });

  it('rejects non-numeric input', () => {
    const result = validatePinForUnlock('12ab');
    expect(result.valid).toBe(false);
  });
});
