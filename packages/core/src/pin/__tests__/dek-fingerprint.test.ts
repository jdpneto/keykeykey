import { describe, it, expect } from 'vitest';
import { sha256 } from '@noble/hashes/sha2.js';
import { dekFingerprint } from '../dek-fingerprint.js';
import { toBase64 } from '../../utils/base64.js';

describe('dekFingerprint', () => {
  it('is the base64 of the first 8 bytes of SHA-256(dek)', () => {
    const dek = new Uint8Array(32).fill(0xab);
    expect(dekFingerprint(dek)).toBe(toBase64(sha256(dek).slice(0, 8)));
  });

  it('is stable for the same DEK and differs for another DEK', () => {
    const a = new Uint8Array(32).fill(1);
    const b = new Uint8Array(32).fill(2);
    expect(dekFingerprint(a)).toBe(dekFingerprint(new Uint8Array(32).fill(1)));
    expect(dekFingerprint(a)).not.toBe(dekFingerprint(b));
  });

  it('does not modify the DEK', () => {
    const dek = new Uint8Array(32).fill(7);
    dekFingerprint(dek);
    expect(dek).toEqual(new Uint8Array(32).fill(7));
  });

  it('matches the mobile app fingerprint format (12 base64 chars)', () => {
    expect(dekFingerprint(new Uint8Array(32))).toMatch(/^[A-Za-z0-9+/]{11}=$/);
  });
});
