import { describe, it, expect, vi, beforeEach } from 'vitest';

const mockInvoke = vi.fn();
vi.mock('@tauri-apps/api/core', () => ({
  invoke: (...args: unknown[]) => mockInvoke(...args),
}));

import { revokeOAuthToken } from '../oauth-revoke';

describe('revokeOAuthToken', () => {
  beforeEach(() => {
    mockInvoke.mockReset();
  });

  it('revokes through the Rust command (the webview CSP blocks direct fetch)', async () => {
    mockInvoke.mockResolvedValue(undefined);
    await revokeOAuthToken('google-drive', 'g-refresh', 'g-client');
    expect(mockInvoke).toHaveBeenCalledWith('revoke_oauth_token', {
      provider: 'google-drive',
      refreshToken: 'g-refresh',
      clientId: 'g-client',
    });
  });

  it('passes Dropbox through too (Rust trades the refresh token for an access token)', async () => {
    mockInvoke.mockResolvedValue(undefined);
    await revokeOAuthToken('dropbox', 'dbx-refresh', 'dbx-client');
    expect(mockInvoke).toHaveBeenCalledWith('revoke_oauth_token', {
      provider: 'dropbox',
      refreshToken: 'dbx-refresh',
      clientId: 'dbx-client',
    });
  });

  it('is best-effort: a failed revocation never throws', async () => {
    mockInvoke.mockRejectedValue('Revocation request failed: offline');
    await expect(revokeOAuthToken('google-drive', 'g-refresh', 'g-client')).resolves.toBe(
      undefined,
    );
  });
});
