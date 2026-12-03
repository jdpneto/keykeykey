/**
 * Settings handlers: get/update settings, PIN management, password generation,
 * active tab URL, clipboard.
 */

import browser from 'webextension-polyfill';
import { generatePassword, calculateEntropy } from '@keykeykey/core';
import type { PasswordGeneratorOptions } from '@keykeykey/core';
import { toBase64 } from '@keykeykey/core/utils';
import { setupPin, validatePin, dekFingerprint, MAX_PIN_ATTEMPTS } from '@keykeykey/core/pin';
import {
  loadSettings,
  saveSettings,
  savePinData,
  clearPinData,
  setPinEnabled,
  dismissPinReentry as dismissPinReentryInStorage,
  clearPinReentryDismissed,
  withPinLock,
} from '../storage.js';
import type { HandlerContext } from '../context.js';
import { rejectIfExternal } from './sender-guard.js';
import type { Settings } from '../../lib/messages.js';

// ---------------------------------------------------------------------------
// GET_SETTINGS
// ---------------------------------------------------------------------------

export async function getSettings(
  _msg: { type: 'GET_SETTINGS' },
  _ctx: HandlerContext,
): Promise<unknown> {
  const settings = await loadSettings();
  return { settings };
}

// ---------------------------------------------------------------------------
// UPDATE_SETTINGS
// ---------------------------------------------------------------------------

export async function updateSettings(
  msg: { type: 'UPDATE_SETTINGS'; settings: Partial<Settings> },
  ctx: HandlerContext,
): Promise<unknown> {
  await saveSettings(msg.settings);

  // Reconfigure auto-lock if relevant settings changed
  if (ctx.autoLock && ('autoLockMode' in msg.settings || 'autoLockMinutes' in msg.settings)) {
    const settings = await loadSettings();
    ctx.autoLock.start(settings.autoLockMode, settings.autoLockMinutes);
  }

  return { ok: true };
}

// ---------------------------------------------------------------------------
// SET_PIN
//
// The PIN-wrapped DEK goes to storage.session (memory only), so PIN unlock
// lasts until the browser closes. `pin_enabled` (non-secret, storage.local)
// remembers that the user wants PIN unlock, so the popup can ask for the PIN
// again after the next master-password unlock.
// ---------------------------------------------------------------------------

export async function setPin(
  msg: { type: 'SET_PIN'; pin: string },
  ctx: HandlerContext,
  sender?: unknown,
): Promise<unknown> {
  const rejected = rejectIfExternal(sender);
  if (rejected) return rejected;
  if (ctx.store.getState().status !== 'unlocked') {
    return { error: 'Vault must be unlocked to set PIN' };
  }
  const validation = validatePin(msg.pin);
  if (!validation.valid) {
    return { error: validation.error ?? 'Invalid PIN' };
  }
  const { header, getDEK } = ctx.store.getState();
  if (!header) return { error: 'Vault must be unlocked to set PIN' };
  const dek = getDEK();
  const { wrappedDEK, salt } = await setupPin(msg.pin, dek);
  await withPinLock(() =>
    savePinData({
      wrappedDEK: toBase64(wrappedDEK),
      salt: toBase64(salt),
      attemptsRemaining: MAX_PIN_ATTEMPTS,
      pinLength: msg.pin.length,
      // Bind the PIN to this vault and DEK (checked by UNLOCK_PIN).
      vaultId: header.vaultId,
      dekFingerprint: dekFingerprint(dek),
    }),
  );
  await setPinEnabled(true);
  await clearPinReentryDismissed();
  return { ok: true };
}

// ---------------------------------------------------------------------------
// REMOVE_PIN
// ---------------------------------------------------------------------------

export async function removePin(
  _msg: { type: 'REMOVE_PIN' },
  _ctx: HandlerContext,
  sender?: unknown,
): Promise<unknown> {
  const rejected = rejectIfExternal(sender);
  if (rejected) return rejected;
  await withPinLock(clearPinData);
  await setPinEnabled(false);
  await clearPinReentryDismissed();
  return { ok: true };
}

// ---------------------------------------------------------------------------
// DISMISS_PIN_REENTRY — "Not now" on the re-enter-PIN prompt. Lasts for this
// browser session; PIN unlock stays turned on.
// ---------------------------------------------------------------------------

export async function dismissPinReentry(
  _msg: { type: 'DISMISS_PIN_REENTRY' },
  _ctx: HandlerContext,
  sender?: unknown,
): Promise<unknown> {
  const rejected = rejectIfExternal(sender);
  if (rejected) return rejected;
  await dismissPinReentryInStorage();
  return { ok: true };
}

// ---------------------------------------------------------------------------
// GENERATE_PASSWORD
// ---------------------------------------------------------------------------

export async function generatePasswordHandler(
  msg: { type: 'GENERATE_PASSWORD'; options: PasswordGeneratorOptions },
  _ctx: HandlerContext,
): Promise<unknown> {
  const options = msg.options as PasswordGeneratorOptions;
  const password = generatePassword(options);
  const entropy = calculateEntropy(options);
  return { password, entropy };
}

// ---------------------------------------------------------------------------
// GET_ACTIVE_TAB_URL
// ---------------------------------------------------------------------------

export async function getActiveTabUrl(
  _msg: { type: 'GET_ACTIVE_TAB_URL' },
  _ctx: HandlerContext,
): Promise<unknown> {
  const tabs = await browser.tabs.query({ active: true, currentWindow: true });
  const url = tabs[0]?.url ?? null;
  return { url };
}

// ---------------------------------------------------------------------------
// CAPTURE_VISIBLE_TAB — screenshot the active tab so the popup can decode
// QR codes shown on the page (used by the TOTP "Scan QR from page" button).
// ---------------------------------------------------------------------------

export async function captureVisibleTab(
  _msg: { type: 'CAPTURE_VISIBLE_TAB' },
  _ctx: HandlerContext,
): Promise<unknown> {
  const dataUrl = await browser.tabs.captureVisibleTab(undefined as never, { format: 'png' });
  return { dataUrl };
}

// ---------------------------------------------------------------------------
// CLIPBOARD_COPIED
// ---------------------------------------------------------------------------

export async function clipboardCopied(
  _msg: { type: 'CLIPBOARD_COPIED' },
  ctx: HandlerContext,
): Promise<unknown> {
  ctx.scheduleClipboardClear();
  return { ok: true };
}
