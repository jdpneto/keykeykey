import { describe, it, expect } from 'vitest';
import * as fc from 'fast-check';
import { ARGON2_PARAM_LIMITS, validateArgon2Params } from './argon2-params.js';
import { ARGON2_PRESETS, KEY_SIZE } from './constants.js';
import type { Argon2Params } from './constants.js';

const { t: T, m: M, p: P } = ARGON2_PARAM_LIMITS;

/** Every Argon2id preset that any shipped build has ever written (see git history). */
const SHIPPED_PRESETS: Argon2Params[] = [
  { t: 2, m: 19_456, p: 1, dkLen: 32 }, // mobile, browser, PIN, backup, desktop ≥ 2026-03-21
  { t: 3, m: 65_536, p: 4, dkLen: 32 }, // desktop 2026-03-05 → 2026-03-21
];

const arbValid = fc.record({
  t: fc.integer({ min: T.min, max: T.max }),
  m: fc.integer({ min: M.min, max: M.max }),
  p: fc.integer({ min: P.min, max: P.max }),
  dkLen: fc.constant(KEY_SIZE),
});

describe('validateArgon2Params', () => {
  it.each(SHIPPED_PRESETS)('accepts shipped preset %o (no existing vault is locked out)', (p) => {
    expect(() => validateArgon2Params(p)).not.toThrow();
  });

  it.each(Object.entries(ARGON2_PRESETS))('accepts the current %s preset', (_name, preset) => {
    expect(() => validateArgon2Params(preset)).not.toThrow();
  });

  it('floor equals the lowest shipped preset', () => {
    expect(T.min).toBe(Math.min(...SHIPPED_PRESETS.map((s) => s.t)));
    expect(M.min).toBe(Math.min(...SHIPPED_PRESETS.map((s) => s.m)));
    expect(P.min).toBe(Math.min(...SHIPPED_PRESETS.map((s) => s.p)));
  });

  it('accepts the exact bounds', () => {
    expect(() => validateArgon2Params({ t: T.min, m: M.min, p: P.min, dkLen: 32 })).not.toThrow();
    expect(() => validateArgon2Params({ t: T.max, m: M.max, p: P.max, dkLen: 32 })).not.toThrow();
  });

  it('rejects t outside 2-10', () => {
    expect(() => validateArgon2Params({ t: 1, m: M.min, p: 1, dkLen: 32 })).toThrow(
      'Argon2 t (iterations) must be 2-10, got 1',
    );
    expect(() => validateArgon2Params({ t: 11, m: M.min, p: 1, dkLen: 32 })).toThrow(
      'Argon2 t (iterations) must be 2-10, got 11',
    );
  });

  it('rejects m outside 19456-262144 (sub-OWASP floor and DoS ceiling)', () => {
    expect(() => validateArgon2Params({ t: 2, m: 8192, p: 1, dkLen: 32 })).toThrow(
      'Argon2 m (memory KiB) must be 19456-262144, got 8192',
    );
    expect(() => validateArgon2Params({ t: 2, m: 262_145, p: 1, dkLen: 32 })).toThrow(
      'Argon2 m (memory KiB) must be 19456-262144, got 262145',
    );
    // A tampered header asking for ~4 TiB must not reach the KDF.
    expect(() => validateArgon2Params({ t: 2, m: 0xffffffff, p: 1, dkLen: 32 })).toThrow(
      'Argon2 m (memory KiB)',
    );
  });

  it('rejects p outside 1-4', () => {
    expect(() => validateArgon2Params({ t: 2, m: M.min, p: 0, dkLen: 32 })).toThrow(
      'Argon2 p (parallelism) must be 1-4, got 0',
    );
    expect(() => validateArgon2Params({ t: 2, m: M.min, p: 5, dkLen: 32 })).toThrow(
      'Argon2 p (parallelism) must be 1-4, got 5',
    );
  });

  it('rejects dkLen other than 32', () => {
    expect(() => validateArgon2Params({ t: 2, m: M.min, p: 1, dkLen: 16 })).toThrow(
      'Argon2 dkLen must be 32, got 16',
    );
  });

  it('rejects non-integer and NaN values (NaN slips through plain < / > checks)', () => {
    expect(() => validateArgon2Params({ t: NaN, m: M.min, p: 1, dkLen: 32 })).toThrow('Argon2 t');
    expect(() => validateArgon2Params({ t: 2, m: 19_456.5, p: 1, dkLen: 32 })).toThrow('Argon2 m');
    expect(() => validateArgon2Params({ t: 2, m: M.min, p: Infinity, dkLen: 32 })).toThrow(
      'Argon2 p',
    );
  });

  it('property: accepts every integer combination inside the bounds', () => {
    fc.assert(
      fc.property(arbValid, (params) => {
        expect(() => validateArgon2Params(params)).not.toThrow();
      }),
      { numRuns: 200 },
    );
  });

  it('property: rejects any uint32 value outside the bounds for any single field', () => {
    const arbOut = (min: number, max: number) =>
      fc.oneof(fc.integer({ min: 0, max: min - 1 }), fc.integer({ min: max + 1, max: 0xffffffff }));
    fc.assert(
      fc.property(
        arbValid,
        fc.constantFrom('t', 'm', 'p'),
        arbOut(T.min, T.max),
        arbOut(M.min, M.max),
        arbOut(P.min, P.max),
        (params, field, badT, badM, badP) => {
          const bad = { t: badT, m: badM, p: badP }[field as 't' | 'm' | 'p'];
          expect(() => validateArgon2Params({ ...params, [field]: bad })).toThrow(
            `Argon2 ${field} `,
          );
        },
      ),
      { numRuns: 300 },
    );
  });
});
