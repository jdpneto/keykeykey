import { z } from 'zod';

export type SyncProvider = 'none' | 'webdav' | 'google-drive' | 'dropbox' | 'onedrive';

export const SyncConfigSchema = z.object({
  provider: z.enum(['none', 'webdav', 'google-drive', 'dropbox', 'onedrive']),
  /**
   * The master password, kept so sync can derive the MEK for any remote salt
   * and unlock remote headers (merge / restore). The config is encrypted only
   * under the DEK, so anyone who obtains the DEK (e.g. through a PIN or
   * biometric unlock, without running Argon2id) also learns the master
   * password. Tracked as PQC audit 2026-12-03 L9: replace with a per-salt MEK
   * cache plus a re-prompt.
   */
  masterPassword: z.string().optional(),
  webdav: z.object({ url: z.string(), username: z.string(), password: z.string() }).optional(),
  googleDrive: z
    .object({
      refreshToken: z.string(),
      clientId: z.string(),
      clientSecret: z.string().optional(),
    })
    .optional(),
  dropbox: z.object({ refreshToken: z.string(), clientId: z.string() }).optional(),
  onedrive: z.object({ refreshToken: z.string(), clientId: z.string() }).optional(),
});

export type SyncConfig = z.infer<typeof SyncConfigSchema>;

export const DEFAULT_SYNC_CONFIG: SyncConfig = { provider: 'none' };
