const fs = require('node:fs');
const path = require('node:path');

// The iOS AutoFill extension is Swift and has no unit-test target that runs
// in CI, so these checks read the source like the Android SecureStore test.
// New PINs are 6-8 digits (core validatePin) and legacy PINs can be 4-8, so
// the PIN field must never submit at a fixed length: a 6-digit PIN submitted
// after 4 digits always fails and burns one of the 5 AutoFill attempts.
function readUnlockView(): string {
  return fs.readFileSync(
    path.join(process.cwd(), 'targets/credential-provider/UnlockView.swift'),
    'utf8',
  );
}

describe('iOS AutoFill UnlockView PIN entry', () => {
  it('does not auto-submit the PIN when it reaches a fixed length', () => {
    const source = readUnlockView();

    expect(source).not.toMatch(/\.onChange\(of:\s*pin\b/);
    expect(source).not.toMatch(/count\s*==\s*\d/);
    expect(source).not.toMatch(/fixed at 4 digits/);
  });

  it('submits only via explicit buttons, gated at the legacy 4-digit minimum', () => {
    const source = readUnlockView();
    const submits = source.match(/onPinUnlock\(pin\)/g) ?? [];

    // Keyboard Done, inline Unlock and nav-bar Unlock.
    expect(submits).toHaveLength(3);
    for (const call of source.matchAll(/^.*onPinUnlock\(pin\).*$/gm)) {
      expect(call[0]).toContain('pin.count >= 4');
    }
  });
});
