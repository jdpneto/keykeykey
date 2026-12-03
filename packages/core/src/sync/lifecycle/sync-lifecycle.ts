import { encryptSyncConfig, decryptSyncConfig } from '../config/encryption.js';
import {
  createAdapterFromConfig,
  createSyncEngineFromConfig,
  initSyncEngine,
  deriveMEKFromAdapter,
} from '../config/factory.js';
import type { AdapterOverrides } from '../config/factory.js';
import type { SyncConfig } from '../config/schema.js';
import { DEFAULT_SYNC_CONFIG } from '../config/schema.js';
import { connectSyncEngine } from '../connect.js';
import { restoreFromCloud as restoreFromCloudCore, decryptRemoteItems } from './restore.js';
import type { RestoreProgressEvent } from './restore.js';
import { deleteCloudVault } from '../delete-cloud-vault.js';
import { mergeItemSets } from '../core/merge.js';
import { generateSyncSalt, deriveMEK } from '../blob/mek.js';
import { SyncEngine } from '../core/sync-engine.js';
import type { SyncableStore, VaultMismatchInfo } from '../core/sync-engine.js';
import { unlockVault, serializeVaultHeader } from '../../crypto/vault-header.js';
import type { VaultHeader } from '../../crypto/vault-header.js';
import { toBase64 } from '../../utils/base64.js';
import { pMap } from '../../utils/concurrency.js';
import type { VaultItem } from '../../models/vault-item.js';
import type { PlatformStorage } from './platform-storage.js';

// ---------------------------------------------------------------------------
// Platform Storage Interface (re-exported for backward compatibility)
// ---------------------------------------------------------------------------

export type { PlatformStorage, StoredItem } from './platform-storage.js';

// ---------------------------------------------------------------------------
// Callbacks Interface
// ---------------------------------------------------------------------------

export interface SyncLifecycleCallbacks {
  onConfigChanged(config: SyncConfig): void;
  onMismatch(info: VaultMismatchInfo): void;
  onMismatchCleared(): void;
  onItemsChanged(): void;
}

/**
 * How `_createEngine` should handle the first sync tick:
 *
 * - `'none'`  — just wire the subscription; don't trigger a sync. Used by
 *   `saveConfig` when the engine is created fresh with no known remote
 *   state (the first sync happens when the Connect UI's own
 *   `triggerSync()` runs).
 * - `'fireAndForget'` — call `engine.sync()` and return immediately,
 *   logging failures. Used by `initAfterUnlock` so unlock isn't held up by
 *   a network round-trip.
 * - `'await'` — call `engine.sync()` and wait for it to finish before
 *   returning. Used by `mergeVaults` / `replaceRemote` so callers that set
 *   `lastSynced` can trust that items have actually been uploaded by the
 *   time the method returns. Prevents a real UX bug where closing the
 *   popup right after Merge/Replace could leave the remote mid-upload.
 */
type InitialSyncMode = 'none' | 'fireAndForget' | 'await';

// ---------------------------------------------------------------------------
// Store type that includes subscribe (needed by connectSyncEngine)
// ---------------------------------------------------------------------------

export interface SubscribableSyncStore extends SyncableStore {
  subscribe: (
    listener: (
      state: { status: string; items: unknown[] },
      prevState: { status: string; items: unknown[] },
    ) => void,
  ) => () => void;
}

// ---------------------------------------------------------------------------
// SyncLifecycle Class
// ---------------------------------------------------------------------------

export class SyncLifecycle {
  private _store: SubscribableSyncStore;
  private _storage: PlatformStorage;
  private _callbacks: SyncLifecycleCallbacks;
  private _getHeader: () => VaultHeader | null;
  private _adapterOverrides?: AdapterOverrides;
  private _engine: SyncEngine | null = null;
  private _disconnect: (() => void) | null = null;
  private _config: SyncConfig | null = null;
  private _mismatchInfo: VaultMismatchInfo | null = null;

  constructor(options: {
    store: SubscribableSyncStore;
    storage: PlatformStorage;
    callbacks: SyncLifecycleCallbacks;
    /** Provide access to the vault header without extending SyncableStore. */
    getHeader: () => VaultHeader | null;
    /** Optional overrides for adapter creation (e.g., chrome.identity token provider). */
    adapterOverrides?: AdapterOverrides;
  }) {
    this._store = options.store;
    this._storage = options.storage;
    this._callbacks = options.callbacks;
    this._getHeader = options.getHeader;
    this._adapterOverrides = options.adapterOverrides;
  }

  // --- Accessors ---

  get config(): SyncConfig | null {
    return this._config;
  }

  get mismatchInfo(): VaultMismatchInfo | null {
    return this._mismatchInfo;
  }

  get engine(): SyncEngine | null {
    return this._engine;
  }

  // --- Lifecycle ---

  async initAfterUnlock(): Promise<SyncConfig> {
    const dek = this._store.getState().getDEK();
    const config = await this._loadConfig(dek);
    this._config = config;
    this._mismatchInfo = null;
    this._callbacks.onConfigChanged(config);

    if (config.provider === 'none' || !config.masterPassword) return config;

    try {
      await this._setupUrlPrefix(config);
      // Unlock should stay snappy — fire the first sync in the background
      // so auth+first-fetch don't gate the UI.
      await this._createAndStartEngine(config, 'fireAndForget');
    } catch (err) {
      console.error(
        '[SyncLifecycle] init failed:',
        err instanceof Error ? err.stack || err.message : err,
      );
    }

    return config;
  }

  async saveConfig(config: SyncConfig): Promise<void> {
    const dek = this._store.getState().getDEK();
    const encrypted = encryptSyncConfig(config, dek);
    await this._storage.saveSyncConfigFile(encrypted);
    this._config = config;
    this._mismatchInfo = null;
    this._callbacks.onConfigChanged(config);

    this._teardownEngine();

    if (config.provider !== 'none' && config.masterPassword) {
      await this._setupUrlPrefix(config);
      // The Connect UI fires its own `triggerSync()` right after
      // `saveConfig`, so don't double-sync here.
      await this._createAndStartEngine(config, 'none');
    } else {
      await this._storage.setSyncUrlPrefix?.(null);
    }
  }

  teardown(): void {
    this._teardownEngine();
    this._config = null;
    this._mismatchInfo = null;
  }

  // --- Sync Operations ---

  async triggerSync(): Promise<{
    lastSynced: string | null;
    error: string | null;
    mismatchInfo?: VaultMismatchInfo | null;
  }> {
    if (this._mismatchInfo) {
      return {
        lastSynced: null,
        error: 'Remote vault mismatch — resolve it before syncing',
        mismatchInfo: this._mismatchInfo,
      };
    }
    if (!this._engine) return { lastSynced: null, error: 'No sync engine' };
    try {
      await this._engine.sync();
      // If the sync surfaced a new mismatch, report it rather than claiming success.
      if (this._mismatchInfo) {
        return {
          lastSynced: null,
          error: 'Remote vault mismatch — resolve it before syncing',
          mismatchInfo: this._mismatchInfo,
        };
      }
      const now = new Date().toISOString();
      return { lastSynced: now, error: null };
    } catch (e) {
      return { lastSynced: null, error: e instanceof Error ? e.message : String(e) };
    }
  }

  getStatus(): { isSyncing: boolean } {
    return { isSyncing: this._engine?.isSyncing() ?? false };
  }

  recordTombstone(id: string): void {
    this._engine?.recordTombstone(id);
  }

  // --- Validation ---

  async validateMasterPassword(password: string): Promise<boolean> {
    const header = this._getHeader();
    if (!header) return false;
    try {
      const dek = await unlockVault(header, password);
      dek.fill(0);
      return true;
    } catch {
      return false;
    }
  }

  // --- Mismatch Resolution ---

  async clearMismatch(): Promise<void> {
    this._teardownEngine();
    this._mismatchInfo = null;
    const dek = this._store.getState().getDEK();
    const config: SyncConfig = { provider: 'none' };
    const encrypted = encryptSyncConfig(config, dek);
    await this._storage.saveSyncConfigFile(encrypted);
    this._config = config;
    await this._storage.setSyncUrlPrefix?.(null);
    this._callbacks.onConfigChanged(config);
    this._callbacks.onMismatchCleared();
  }

  async replaceRemote(): Promise<{ success: boolean; error?: string }> {
    try {
      const config = this._config;
      if (!config || config.provider === 'none' || !config.masterPassword)
        return { success: false, error: 'No sync configured or master password missing' };

      const adapter = createAdapterFromConfig(config, this._adapterOverrides);
      if (!adapter) return { success: false, error: 'Could not create adapter' };

      // Tear down the old engine up-front so any in-flight debounce timer is
      // cancelled before we overwrite the remote blob with a fresh mek.
      this._teardownEngine();

      const header = this._getHeader();
      if (!header) return { success: false, error: 'Vault header not available' };
      const syncSalt = generateSyncSalt();
      const mek = await deriveMEK(config.masterPassword, syncSalt, header.argon2Params);
      const vaultHeaderBytes = serializeVaultHeader(header);

      await deleteCloudVault(adapter, mek, syncSalt, vaultHeaderBytes, header.argon2Params);

      // `'await'` so the UI's subsequent `setLastSynced(...)` doesn't lie —
      // items must be on the remote by the time we return `success: true`.
      await this._createEngine(
        config,
        mek,
        syncSalt,
        vaultHeaderBytes,
        header.argon2Params,
        'await',
      );

      this._mismatchInfo = null;
      this._callbacks.onMismatchCleared();
      return { success: true };
    } catch (e) {
      return { success: false, error: e instanceof Error ? e.message : String(e) };
    }
  }

  async replaceLocal(): Promise<{ success: boolean; error?: string }> {
    const config = this._config;
    if (!config || config.provider === 'none' || !config.masterPassword)
      return { success: false, error: 'No sync configured or master password missing' };
    const result = await this.restoreFromCloud(config, config.masterPassword);
    if (result.success) {
      this._mismatchInfo = null;
      this._callbacks.onMismatchCleared();
    }
    return result;
  }

  async mergeVaults(): Promise<{
    success: boolean;
    error?: string;
    added?: number;
    updated?: number;
  }> {
    const config = this._config;
    let engineTornDown = false;
    try {
      if (!config || config.provider === 'none' || !config.masterPassword)
        return { success: false, error: 'No sync configured or master password missing' };

      const adapter = createAdapterFromConfig(config, this._adapterOverrides);
      if (!adapter) return { success: false, error: 'Could not create adapter' };

      // 1. Download and decrypt remote vault
      const restoreResult = await restoreFromCloudCore(adapter, config.masterPassword);

      // 2. Decrypt and validate every remote item (all-or-nothing) BEFORE
      //    touching the store or local storage.
      const remoteHeader = restoreResult.header;
      const remoteDEK = await unlockVault(remoteHeader, config.masterPassword);
      let remoteItems: VaultItem[];
      try {
        remoteItems = (await decryptRemoteItems(restoreResult, remoteDEK)).map((r) => r.item);
      } finally {
        remoteDEK.fill(0);
      }

      // 3. Merge with local items (LWW)
      const localItems = this._store.getState().items;
      const { merged, added, updated } = mergeItemSets(localItems, remoteItems);

      // Tear the old engine down BEFORE we mutate the local store. Otherwise
      // its store-subscription would schedule a debounced sync against the
      // now-stale mek/syncSalt and surface as a spurious mismatch after the
      // fresh engine has already taken over. destroy() in _teardownEngine
      // also clears any pending debounce timer. Not earlier: if the download
      // or validation above fails, the running engine is left untouched.
      this._teardownEngine();
      engineTornDown = true;

      // 4. Update store
      this._store.setState({ items: merged });

      // 5. Persist all merged items
      await this._storage.deleteAllItems();
      await pMap(merged, async (item) => {
        const encBytes = this._store.getState().encryptItem(item);
        await this._storage.saveEncryptedItem(
          item.id,
          item.type,
          toBase64(encBytes),
          item.createdAt,
          item.updatedAt,
        );
      });

      // 6. Wipe remote and recreate engine with fresh salt (same as replaceRemote).
      // The merged items are now local — the engine will upload them on initial sync.
      const header = this._getHeader();
      if (!header) return { success: false, error: 'Vault header not available after merge' };
      const syncSalt = generateSyncSalt();
      const mek = await deriveMEK(config.masterPassword, syncSalt, header.argon2Params);
      const vaultHeaderBytes = serializeVaultHeader(header);
      await deleteCloudVault(adapter, mek, syncSalt, vaultHeaderBytes, header.argon2Params);
      // `'await'` so the merged items are on the remote by the time we
      // return `success: true` — otherwise the UI's `setLastSynced(...)`
      // can fire before the upload finishes.
      await this._createEngine(
        config,
        mek,
        syncSalt,
        vaultHeaderBytes,
        header.argon2Params,
        'await',
      );

      this._mismatchInfo = null;
      this._callbacks.onItemsChanged();
      this._callbacks.onMismatchCleared();

      return { success: true, added, updated };
    } catch (e) {
      // A failure after the teardown (persisting, wiping the remote, deriving
      // the new MEK) would otherwise leave background sync silently stopped
      // until the next unlock. Restart it the same way unlock does; the
      // engine re-reads the remote and re-flags a mismatch if one remains.
      if (engineTornDown && !this._engine && config) {
        await this._createAndStartEngine(config, 'fireAndForget').catch((err: unknown) => {
          console.error(
            '[SyncLifecycle] restarting sync after failed merge failed:',
            err instanceof Error ? err.message : err,
          );
        });
      }
      return { success: false, error: e instanceof Error ? e.message : String(e) };
    }
  }

  // --- Restore ---
  // NOTE: restoreFromCloud saves the header and items to platform storage,
  // but does NOT replace the in-memory vault store or create a sync engine.
  // The caller (platform vault context) must:
  //   1. Re-create and unlock the vault store with the restored header/items
  //   2. Call initAfterUnlock() to set up the sync engine

  async restoreFromCloud(
    config: SyncConfig,
    masterPassword: string,
    onProgress?: (event: RestoreProgressEvent) => void,
  ): Promise<{ success: boolean; error?: string; itemCount?: number }> {
    try {
      const adapter = createAdapterFromConfig(config, this._adapterOverrides);
      if (!adapter) return { success: false, error: 'Could not create adapter' };

      await this._setupUrlPrefix(config);

      // 1. Download, verify manifest hashes, and unlock the remote header.
      const result = await restoreFromCloudCore(adapter, masterPassword, onProgress);
      const dek = await unlockVault(result.header, masterPassword);
      try {
        // 2. Decrypt and validate EVERY remote item before writing anything.
        //    A bad remote item throws here and leaves the local vault untouched.
        const restored = await decryptRemoteItems(result, dek);

        // 3. Replace local data: header, then items (original ciphertext).
        //    NOT atomic: PlatformStorage has no transaction, so a storage
        //    failure partway through (quota, I/O, app killed) can leave the
        //    remote header with local items deleted or partly replaced. The
        //    remote is intact, so re-running the restore repairs it. A
        //    transactional `PlatformStorage.replaceVault(header, items)` is a
        //    tracked follow-up.
        const headerBytes = serializeVaultHeader(result.header);
        await this._storage.saveVaultHeader(toBase64(headerBytes));
        await this._storage.setVaultSetupComplete(true);
        await this._storage.deleteAllItems();
        let importedCount = 0;
        const importTotal = restored.length;
        await pMap(restored, async ({ item, encrypted }) => {
          await this._storage.saveEncryptedItem(
            item.id,
            item.type,
            toBase64(encrypted),
            item.createdAt,
            item.updatedAt,
          );
          importedCount++;
          onProgress?.({ phase: 'importing', completed: importedCount, total: importTotal });
        });
        const itemCount = restored.length;

        // 4. Save config with master password
        const configWithPassword: SyncConfig = { ...config, masterPassword };
        const encrypted = encryptSyncConfig(configWithPassword, dek);
        await this._storage.saveSyncConfigFile(encrypted);
        this._config = configWithPassword;
        this._callbacks.onConfigChanged(configWithPassword);

        return { success: true, itemCount };
      } finally {
        dek.fill(0);
      }
    } catch (e) {
      return { success: false, error: e instanceof Error ? e.message : String(e) };
    }
  }

  // --- Private Helpers ---

  private async _loadConfig(dek: Uint8Array): Promise<SyncConfig> {
    const data = await this._storage.loadSyncConfigFile();
    if (!data) return DEFAULT_SYNC_CONFIG;
    try {
      return decryptSyncConfig(data, dek);
    } catch {
      return DEFAULT_SYNC_CONFIG;
    }
  }

  // No unsafe casting — header access is via the injected getHeader callback

  private _teardownEngine(): void {
    if (this._disconnect) {
      this._disconnect();
      this._disconnect = null;
    }
    if (this._engine) {
      // destroy() cancels *all* timers (periodic + debounce) and marks the
      // engine as stopped, so any pending scheduleSync debounce cannot fire a
      // sync after teardown. Using stopPeriodicSync alone leaves the 2-second
      // debounce timer live, which surfaced as a spurious canRestore: false
      // mismatch after mergeVaults / replaceRemote updated the remote blob
      // with a fresh mek.
      this._engine.destroy();
      this._engine = null;
    }
  }

  private async _setupUrlPrefix(config: SyncConfig): Promise<void> {
    const urlPrefix = config.provider === 'webdav' && config.webdav ? config.webdav.url : null;
    await this._storage.setSyncUrlPrefix?.(urlPrefix);
  }

  private async _createAndStartEngine(
    config: SyncConfig,
    initialSyncMode: InitialSyncMode,
  ): Promise<void> {
    const header = this._getHeader();
    if (!header) throw new Error('Vault header not available — cannot create sync engine');
    const vaultHeaderBytes = serializeVaultHeader(header);

    const mekResult = await deriveMEKFromAdapter(
      createAdapterFromConfig(config, this._adapterOverrides)!,
      config.masterPassword!,
      header.argon2Params,
    );

    // Label every blob the engine writes with the params the MEK was actually
    // derived with — the remote preamble's when a blob exists. Using the local
    // header's params here would write a preamble that doesn't match its MEK
    // whenever the two differ, making the remote undecryptable (permanent
    // vault mismatch) on every device.
    await this._createEngine(
      config,
      mekResult.mek,
      mekResult.syncSalt,
      vaultHeaderBytes,
      mekResult.mekArgon2Params,
      initialSyncMode,
    );
  }

  private async _createEngine(
    config: SyncConfig,
    mek: Uint8Array,
    syncSalt: Uint8Array,
    vaultHeaderBytes: Uint8Array,
    argon2Params: import('../../crypto/constants.js').Argon2Params,
    initialSyncMode: InitialSyncMode,
  ): Promise<void> {
    let engine: SyncEngine | null = null;
    const handleMismatch = (info: VaultMismatchInfo) => {
      // Only process mismatches from the engine that is currently active on
      // the lifecycle. An engine torn down mid-sync (e.g. by mergeVaults /
      // replaceRemote) may still resolve its in-flight readVaultBlob against
      // the new remote blob and trip a spurious canRestore: false mismatch —
      // this identity check drops those stale events so they don't clobber
      // the fresh engine's clean state.
      if (this._engine !== engine) return;
      // Keep the engine alive — we only flag the mismatch. triggerSync() and
      // periodic sync both check _mismatchInfo and bail out early, which
      // prevents the engine from re-detecting the same mismatch on every tick
      // and avoids the stale "No sync engine" error on subsequent manual syncs.
      this._mismatchInfo = info;
      // Stop the periodic timer so we don't spam the mismatch callback.
      this._engine?.stopPeriodicSync();
      this._callbacks.onMismatch(info);
    };

    engine = createSyncEngineFromConfig(
      config,
      this._store,
      mek,
      syncSalt,
      vaultHeaderBytes,
      argon2Params,
      handleMismatch,
      this._adapterOverrides,
    );

    if (engine) {
      this._engine = engine;
      switch (initialSyncMode) {
        case 'none':
          this._disconnect = connectSyncEngine(this._store, engine);
          break;
        case 'fireAndForget':
          // Subscribe to store changes first so the engine is wired up
          // even if the initial sync fails.
          this._disconnect = initSyncEngine(engine, this._store);
          break;
        case 'await':
          try {
            await engine.sync();
          } catch (err) {
            console.warn(
              '[SyncLifecycle] Initial sync (await mode) failed:',
              err instanceof Error ? err.message : err,
            );
          }
          this._disconnect = connectSyncEngine(this._store, engine);
          break;
      }
      engine.startPeriodicSync(60_000);
    }
  }
}
