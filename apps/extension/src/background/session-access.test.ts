/**
 * storage.session holds the PIN-wrapped DEK. Chrome lets an extension widen
 * storage.session to content scripts with
 * `setAccessLevel({ accessLevel: 'TRUSTED_AND_UNTRUSTED_CONTEXTS' })`; content
 * scripts run inside web pages, so that would expose the DEK blob to any page a
 * compromised renderer controls. Pin that no source file ever does it.
 */
import { describe, expect, it } from 'vitest';

const sources = import.meta.glob(['../**/*.{ts,tsx}', '!../**/*.test.{ts,tsx}'], {
  query: '?raw',
  import: 'default',
  eager: true,
}) as Record<string, string>;

describe('storage.session access level', () => {
  it('scans the extension sources', () => {
    expect(Object.keys(sources).length).toBeGreaterThan(20);
    expect(Object.keys(sources)).toContain('./storage.ts');
  });

  it('is never widened to untrusted (content-script) contexts', () => {
    const offenders = Object.entries(sources)
      .filter(([, code]) => code.includes('TRUSTED_AND_UNTRUSTED_CONTEXTS'))
      .map(([file]) => file);
    expect(offenders).toEqual([]);
  });

  it('is only ever set to TRUSTED_CONTEXTS', () => {
    for (const [file, code] of Object.entries(sources)) {
      for (const match of code.matchAll(/setAccessLevel\(\s*\{\s*accessLevel:\s*'([A-Z_]+)'/g)) {
        expect({ file, level: match[1] }).toEqual({ file, level: 'TRUSTED_CONTEXTS' });
      }
    }
  });
});
