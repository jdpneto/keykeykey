/**
 * Vault lifecycle handlers: status, setup, unlock (password + PIN), lock, validate, reset.
 */

import browser from 'webextension-polyfill';
import {
  generateRecoveryKey,
  createVaultHeader,
  serializeVaultHeader,
  deserializeVaultHeader,
  ARGON2_PRESETS,
  unlockVault,
} from '@keykeykey/core/crypto';
import type { VaultHeader } from '@keykeykey/core/crypto';
import { toBase64, fromBase64 } from '@keykeykey/core/utils';
import { unwrapDekWithPin, dekFingerprint, MAX_PIN_ATTEMPTS } from '@keykeykey/core/pin';
import {
  saveVaultHeader,
  loadEncryptedItems,
  deleteEncryptedItem,
  loadPinData,
  savePinData,
  updatePinAttempts,
  clearPinData,
  withPinLock,
  isPinEnabled,
  setPinEnabled,
  isPinReentryDismissed,
  clearPinReentryDismissed,
  clearSyncConfig,
  clearSyncConfigEncrypted,
} from '../storage.js';
import type { HandlerContext } from '../context.js';
import { rejectIfExternal, isFromOurExtension } from './sender-guard.js';

// ---------------------------------------------------------------------------
// GET_STATUS
// ---------------------------------------------------------------------------

export async function getStatus(
  _msg: { type: 'GET_STATUS' },
  ctx: HandlerContext,
): Promise<unknown> {
  const state = ctx.store.getState();
  const status = !ctx.headerBase64
    ? 'needs_setup'
    : state.status === 'unlocked'
      ? 'unlocked'
      : 'locked';
  const pinData = await loadPinData();
  const hasPIN = pinData !== null;
  const pinNeedsReentry = !hasPIN && status !== 'needs_setup' && (await isPinEnabled());
  const promptPinReentry = pinNeedsReentry && !(await isPinReentryDismissed());
  return {
    status,
    hasPIN,
    pinLength: pinData?.pinLength ?? null,
    pinNeedsReentry,
    promptPinReentry,
    itemCount: state.items.length,
  };
}

// ---------------------------------------------------------------------------
// SETUP
// ---------------------------------------------------------------------------

export async function setup(
  msg: { type: 'SETUP'; password: string },
  ctx: HandlerContext,
): Promise<unknown> {
  const { raw, formatted } = generateRecoveryKey();
  const { header } = await createVaultHeader(msg.password, raw, ARGON2_PRESETS.browser);

  // Serialize and persist
  const serialized = serializeVaultHeader(header);
  const b64 = toBase64(serialized);
  await saveVaultHeader(b64);
  ctx.headerBase64 = b64;

  // Load header into store and unlock (no items yet)
  ctx.store.getState().loadHeader(header);
  await ctx.store.getState().unlock(msg.password, []);

  // Start auto-lock
  ctx.startAutoLock();

  // Initialize sync lifecycle (needed for CONFIGURE_SYNC)
  const lc = ctx.initLifecycle(ctx.syncableStore, () => ctx.store.getState().header ?? null);
  await lc.initAfterUnlock();

  await browser.storage.local.remove('last_connected_provider');
  return { recoveryKey: formatted };
}

// ---------------------------------------------------------------------------
// UNLOCK
// ---------------------------------------------------------------------------

export async function unlock(
  msg: { type: 'UNLOCK'; password: string },
  ctx: HandlerContext,
): Promise<unknown> {
  if (!ctx.headerBase64) {
    return { error: 'No vault found. Please set up first.' };
  }

  try {
    const headerBytes = fromBase64(ctx.headerBase64);
    const header = deserializeVaultHeader(headerBytes);
    ctx.store.getState().loadHeader(header);

    // Load encrypted items from storage
    const encItemMap = await loadEncryptedItems();
    const encryptedItems = Object.values(encItemMap).map(fromBase64);

    await ctx.store.getState().unlock(msg.password, encryptedItems);
    await dropStalePin(ctx);
    ctx.startAutoLock();

    // Initialize sync after unlock
    const lc = ctx.initLifecycle(ctx.syncableStore, () => ctx.store.getState().header ?? null);
    await lc.initAfterUnlock();

    return { ok: true };
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : 'Unlock failed';
    if (errMsg === 'invalid tag') {
      return { error: 'Incorrect master password.' };
    }
    return { error: errMsg };
  }
}

// ---------------------------------------------------------------------------
// UNLOCK_PIN
// ---------------------------------------------------------------------------

export async function unlockPin(
  msg: { type: 'UNLOCK_PIN'; pin: string },
  ctx: HandlerContext,
  sender?: unknown,
): Promise<unknown> {
  const rejected = rejectIfExternal(sender);
  if (rejected) return rejected;
  // One PIN attempt at a time, so parallel guesses cannot share a counter.
  return withPinLock(() => unlockPinSerialized(msg.pin, ctx));
}

const PIN_LOCKED_OUT = { error: 'PIN locked out. Use master password.' };
const PIN_OUT_OF_DATE = { error: 'PIN is out of date. Use your master password.' };

async function unlockPinSerialized(pin: string, ctx: HandlerContext): Promise<unknown> {
  const pinData = await loadPinData();
  if (!pinData) {
    // The wrapped DEK lives in storage.session, so it is gone after a browser
    // restart or a lockout.
    return { error: 'PIN unlock is not available. Use your master password.' };
  }
  if (!ctx.headerBase64) {
    return { error: 'No vault found' };
  }
  if (pinData.attemptsRemaining <= 0) {
    // Left at 0 by an unlock that was cut off mid-KDF.
    await clearPinData();
    return PIN_LOCKED_OUT;
  }

  // Take the attempt before the slow KDF, so a guess still counts if the
  // service worker is stopped while Argon2id runs. Given back below unless
  // the PIN turns out to be wrong.
  const remaining = pinData.attemptsRemaining - 1;
  await savePinData({ ...pinData, attemptsRemaining: remaining });

  let dek: Uint8Array | null;
  try {
    dek = await unwrapDekWithPin(pin, {
      wrappedDEK: fromBase64(pinData.wrappedDEK),
      salt: fromBase64(pinData.salt),
    });
  } catch {
    dek = null;
  }

  if (!dek) {
    if (remaining <= 0) {
      await clearPinData();
      return PIN_LOCKED_OUT;
    }
    return { error: `Wrong PIN. ${remaining} attempts remaining.` };
  }

  let header: VaultHeader;
  try {
    header = deserializeVaultHeader(fromBase64(ctx.headerBase64));
  } catch (err) {
    // Not a wrong PIN (the tag verified), so give the attempt back.
    dek.fill(0);
    await updatePinAttempts(pinData.attemptsRemaining);
    return { error: err instanceof Error ? err.message : 'PIN unlock failed' };
  }

  // The PIN wraps the DEK of the vault it was set on. If sync has since
  // replaced that vault, unlocking with the old DEK would show an empty vault
  // and encrypt new items with a key the vault no longer uses.
  if (pinData.vaultId !== header.vaultId || pinData.dekFingerprint !== dekFingerprint(dek)) {
    dek.fill(0);
    // pin_enabled stays set, so the user is asked to re-enter the PIN.
    await clearPinData();
    return PIN_OUT_OF_DATE;
  }

  try {
    ctx.store.getState().loadHeader(header);
    const encItemMap = await loadEncryptedItems();
    const encryptedItems = Object.values(encItemMap).map(fromBase64);
    ctx.store.getState().unlockWithDEK(dek, encryptedItems);
  } catch (err) {
    dek.fill(0);
    await updatePinAttempts(pinData.attemptsRemaining);
    return { error: err instanceof Error ? err.message : 'PIN unlock failed' };
  }

  // A correct PIN resets the counter.
  await updatePinAttempts(MAX_PIN_ATTEMPTS);

  ctx.startAutoLock();

  // Initialize sync after PIN unlock
  const lc = ctx.initLifecycle(ctx.syncableStore, () => ctx.store.getState().header ?? null);
  await lc.initAfterUnlock();

  return { success: true };
}

/**
 * After a master-password unlock the real DEK is known: drop a session PIN
 * that wraps a different one (or belongs to another vault), so the user is
 * asked to set it again instead of hitting "out of date" at the next unlock.
 */
async function dropStalePin(ctx: HandlerContext): Promise<void> {
  await withPinLock(async () => {
    const pinData = await loadPinData();
    if (!pinData) return;
    const state = ctx.store.getState();
    if (
      pinData.vaultId !== state.header?.vaultId ||
      pinData.dekFingerprint !== dekFingerprint(state.getDEK())
    ) {
      await clearPinData();
    }
  });
}

// ---------------------------------------------------------------------------
// LOCK
// ---------------------------------------------------------------------------

export async function lock(_msg: { type: 'LOCK' }, ctx: HandlerContext): Promise<unknown> {
  ctx.teardownLifecycle();
  ctx.store.getState().lock();
  ctx.autoLock?.stop();
  return { ok: true };
}

// ---------------------------------------------------------------------------
// VALIDATE_MASTER_PASSWORD
// ---------------------------------------------------------------------------

export async function validateMasterPassword(
  msg: { type: 'VALIDATE_MASTER_PASSWORD'; password: string },
  ctx: HandlerContext,
  sender?: unknown,
): Promise<unknown> {
  const rejected = rejectIfExternal(sender);
  if (rejected) return rejected;
  if (ctx.store.getState().status !== 'unlocked') return { valid: false, error: 'Vault is locked' };
  // Validate directly against vault header — no lifecycle needed
  if (!ctx.headerBase64) return { valid: false, error: 'No vault found' };
  try {
    const headerBytes = fromBase64(ctx.headerBase64);
    const header = deserializeVaultHeader(headerBytes);
    const dek = await unlockVault(header, msg.password);
    dek.fill(0); // Zero key material immediately
    return { valid: true };
  } catch {
    return { valid: false };
  }
}

// ---------------------------------------------------------------------------
// RESET_VAULT
// ---------------------------------------------------------------------------

export async function resetVault(
  _msg: { type: 'RESET_VAULT' },
  ctx: HandlerContext,
  sender?: unknown,
): Promise<unknown> {
  // Only allow from popup/background (not content scripts or other extensions)
  if (!isFromOurExtension(sender)) return { error: 'Reset not allowed from content scripts' };
  // Tear down sync engine before clearing data
  ctx.teardownLifecycle();
  // Core store reset (zeros DEK, clears items, sets header to null)
  ctx.store.getState().resetVault();
  // Clear headerBase64 so GET_STATUS returns 'needs_setup'
  ctx.headerBase64 = null;
  // Stop auto-lock since vault is being destroyed
  ctx.autoLock?.stop();
  ctx.autoLock = null;
  // Clear all persisted data
  const allItems = await loadEncryptedItems();
  for (const id of Object.keys(allItems)) {
    await deleteEncryptedItem(id);
  }
  await saveVaultHeader('');
  await clearPinData();
  await setPinEnabled(false);
  await clearPinReentryDismissed();
  await clearSyncConfig();
  await clearSyncConfigEncrypted();
  await browser.storage.local.remove('last_connected_provider');
  return { ok: true };
}
