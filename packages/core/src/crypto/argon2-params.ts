/**
 * Argon2id parameter bounds — the single policy applied to every set of
 * parameters that arrives from storage or the network (local vault header,
 * sync blob preamble, encrypted backup preamble) and to every re-wrap.
 *
 * Why bounds matter even though the params are implicitly authenticated
 * (a tampered `t`/`m`/`p` derives a different KEK, so the DEK unwrap fails):
 * the KDF runs *before* that check. Without a ceiling a tampered header or
 * blob can request e.g. m ≈ 4 TiB and hang or OOM the app at unlock. Without
 * a floor a re-wrap could silently downgrade the KDF cost.
 *
 * The bounds are chosen so that no vault, sync blob or backup ever written by
 * a shipped build is rejected. Every preset in the git history:
 * - `{ t: 2, m: 19_456, p: 1 }` — mobile, browser, PIN, backup, and desktop
 *   since 2026-03-21 (OWASP minimum).
 * - `{ t: 3, m: 65_536, p: 4 }` — desktop, 2026-03-05 → 2026-03-21.
 *
 * The floor is therefore the lowest shipped preset, and the ceilings keep
 * DoS bounded (256 MiB is the limit the sync preamble check always enforced;
 * p ≤ 4 covers the old desktop preset — the iOS/Android autofill extensions
 * only accept p = 1 anyway).
 */

import type { Argon2Params } from './constants.js';
import { KEY_SIZE } from './constants.js';

/** Inclusive bounds for each Argon2id parameter. */
export const ARGON2_PARAM_LIMITS = {
  /** Iterations. */
  t: { min: 2, max: 10 },
  /** Memory in KiB (19 MiB … 256 MiB). */
  m: { min: 19_456, max: 262_144 },
  /** Lanes. */
  p: { min: 1, max: 4 },
} as const;

function checkRange(value: number, name: string, label: string, min: number, max: number): void {
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new Error(`Argon2 ${name} (${label}) must be ${min}-${max}, got ${value}`);
  }
}

/**
 * Validate Argon2id parameters against {@link ARGON2_PARAM_LIMITS}.
 *
 * Call this before running the KDF on any parameters that were read from
 * storage or the network, and before re-wrapping a key with new parameters.
 *
 * @throws {Error} If any parameter is not an integer or is out of bounds,
 *   or if dkLen is not {@link KEY_SIZE}.
 */
export function validateArgon2Params(params: Argon2Params): void {
  const { t, m, p } = ARGON2_PARAM_LIMITS;
  checkRange(params.t, 't', 'iterations', t.min, t.max);
  checkRange(params.m, 'm', 'memory KiB', m.min, m.max);
  checkRange(params.p, 'p', 'parallelism', p.min, p.max);
  if (params.dkLen !== KEY_SIZE) {
    throw new Error(`Argon2 dkLen must be ${KEY_SIZE}, got ${params.dkLen}`);
  }
}
