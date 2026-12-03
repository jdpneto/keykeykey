import { invoke } from '@tauri-apps/api/core';

/** OAuth providers whose grants can be revoked on disconnect. */
export type RevocableOAuthProvider = 'google-drive' | 'dropbox';

/**
 * Revoke a (legacy) OAuth sync grant on disconnect. Best-effort — never throws.
 *
 * Goes through the Rust `revoke_oauth_token` command, which only talks to the
 * providers' fixed revocation endpoints: the webview CSP (`connect-src 'self'
 * ipc: http://ipc.localhost`) blocks direct `fetch` to provider APIs. For
 * Dropbox, Rust first trades the refresh token for an access token, because
 * `/2/auth/token/revoke` only accepts an access token (revoking it also
 * disables the refresh token behind it).
 */
export async function revokeOAuthToken(
  provider: RevocableOAuthProvider,
  refreshToken: string,
  clientId: string,
): Promise<void> {
  try {
    await invoke('revoke_oauth_token', { provider, refreshToken, clientId });
  } catch {
    // Best-effort: disconnecting must succeed even if the provider is unreachable.
  }
}
