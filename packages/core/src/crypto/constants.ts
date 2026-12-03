/**
 * Cryptographic constants and parameter presets for KeyKeyKey vault encryption.
 *
 * All sizes are in bytes. Every platform uses a SINGLE unified Argon2id preset
 * (19 MiB memory, 2 iterations, 1 parallelism — the OWASP minimum) so the same
 * vault header derives identical keys on mobile, desktop, and the browser.
 * See the ARGON2_PRESETS note below for why native KDFs force this.
 *
 * @see https://cheatsheetseries.owasp.org/cheatsheets/Password_Storage_Cheat_Sheet.html
 */

/** Argon2id tuning parameters for key derivation. */
export type Argon2Params = {
  /** Time cost — number of iterations (t) */
  readonly t: number;
  /** Memory cost in KiB (m) */
  readonly m: number;
  /** Parallelism degree (p) */
  readonly p: number;
  /** Derived key length in bytes */
  readonly dkLen: number;
};

/**
 * Per-platform Argon2id parameter presets.
 *
 * These can be upgraded over time and are stored in the vault header
 * so old vaults continue to work after a parameter bump.
 */
export const ARGON2_PRESETS = {
  /** Desktop: unified with mobile/browser for cross-platform sync compatibility.
   *  Argon2id is deterministic, so any parameter set *should* derive the same
   *  key on every implementation. An earlier note here claimed the native ones
   *  diverge from @noble/hashes at higher parameters; that was never reproduced
   *  — the desktop Rust KAT (`test_argon2id_known_answer_vectors`, which
   *  includes t=3 / p=4) matches noble byte for byte. What is still missing is
   *  a multi-preset KAT run in CI for react-native-argon2, Swift (libsodium)
   *  and Kotlin, so every platform keeps this single preset until those exist
   *  (PQC audit 2026-12-03, L4/L16). Bounds: see `argon2-params.ts`. */
  desktop: { t: 2, m: 19_456, p: 1, dkLen: 32 } satisfies Argon2Params,
  /** Mobile: 19 MiB, 2 iterations, 1 thread (OWASP minimum) */
  mobile: { t: 2, m: 19_456, p: 1, dkLen: 32 } satisfies Argon2Params,
  /** Browser extension: same as mobile */
  browser: { t: 2, m: 19_456, p: 1, dkLen: 32 } satisfies Argon2Params,
  /** PIN quick-unlock: same as mobile/browser. A PIN has too little entropy for any KDF cost to
   *  stop an offline guess, and the attempt lockout only limits guesses made through the app UI.
   *  The PIN-wrapped DEK is protected by where it is kept (memory-only storage or an OS keystore). */
  pin: { t: 2, m: 19_456, p: 1, dkLen: 32 } satisfies Argon2Params,
} as const;

export type Argon2Preset = keyof typeof ARGON2_PRESETS;

/** 256-bit symmetric key length (DEK and KEK). */
export const KEY_SIZE = 32;

/** 128-bit salt for Argon2id. */
export const SALT_SIZE = 16;

/** 192-bit nonce for XChaCha20-Poly1305. */
export const NONCE_SIZE = 24;

/** 128-bit Poly1305 authentication tag. */
export const TAG_SIZE = 16;

/** Total overhead added by managedNonce XChaCha20-Poly1305: nonce + tag. */
export const MANAGED_NONCE_OVERHEAD = NONCE_SIZE + TAG_SIZE; // 40 bytes

/** Current vault header schema version. */
export const VAULT_VERSION = 2;

/** Length in bytes for the raw recovery key (128 bits). */
export const RECOVERY_KEY_BYTES = 16;
