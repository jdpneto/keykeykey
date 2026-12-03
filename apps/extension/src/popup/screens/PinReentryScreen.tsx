/**
 * Shown once per browser session after a master-password unlock when PIN
 * unlock is turned on but no PIN is armed.
 *
 * The PIN-wrapped DEK lives in browser.storage.session (memory only), so it is
 * gone after a browser restart, an extension update, or a PIN lockout. Only the
 * non-secret `pin_enabled` preference survives; the DEK cannot be re-wrapped
 * without the PIN, so the user is asked for it again here. "Not now" hides the
 * prompt until the browser restarts; "Turn off PIN unlock" clears the preference.
 */

import React, { useState } from 'react';
import { useTheme } from '../../lib/theme.js';
import { sendMessage } from '../hooks/useMessage.js';
import { PinSetupForm } from '../components/PinSetupForm.js';

interface PinReentryScreenProps {
  /** Called once the PIN is re-armed, dismissed, or turned off. */
  onDone: () => void;
}

export function PinReentryScreen({ onDone }: PinReentryScreenProps) {
  const { theme } = useTheme();
  const [busy, setBusy] = useState(false);

  const send = async (type: 'DISMISS_PIN_REENTRY' | 'REMOVE_PIN') => {
    setBusy(true);
    try {
      await sendMessage({ type });
    } finally {
      setBusy(false);
      onDone();
    }
  };

  const inputStyle: React.CSSProperties = {
    width: '100%',
    padding: `${theme.spacing.sm}px ${theme.spacing.md}px`,
    background: theme.colors.inputBackground,
    border: `1px solid ${theme.colors.border}`,
    borderRadius: theme.radii.md,
    color: theme.colors.text,
    fontSize: theme.typography.sizes.sm,
    outline: 'none',
    boxSizing: 'border-box',
  };
  const labelStyle: React.CSSProperties = {
    display: 'block',
    fontSize: theme.typography.sizes.xs,
    color: theme.colors.textSecondary,
    marginBottom: 4,
  };
  const eyeButtonStyle: React.CSSProperties = {
    background: 'none',
    border: 'none',
    color: theme.colors.textSecondary,
    cursor: 'pointer',
    padding: 4,
    display: 'flex',
    alignItems: 'center',
    flexShrink: 0,
  };
  const linkStyle: React.CSSProperties = {
    background: 'none',
    border: 'none',
    color: theme.colors.textSecondary,
    fontSize: theme.typography.sizes.xs,
    cursor: busy ? 'not-allowed' : 'pointer',
    textDecoration: 'underline',
  };

  return (
    <div
      style={{
        padding: theme.spacing.lg,
        display: 'flex',
        flexDirection: 'column',
        gap: theme.spacing.md,
      }}
    >
      <div style={{ textAlign: 'center' }}>
        <h1
          style={{
            fontSize: theme.typography.sizes.xl,
            fontWeight: theme.typography.weights.bold,
            color: theme.colors.text,
            margin: 0,
          }}
        >
          Re-enter your PIN
        </h1>
        <p
          style={{
            fontSize: theme.typography.sizes.xs,
            color: theme.colors.textSecondary,
            margin: `${theme.spacing.xs}px 0 0 0`,
          }}
        >
          KeyKeyKey keeps your PIN unlock key in memory only, so it is cleared when the browser
          closes. Enter a 6–8 digit PIN to use PIN unlock until then.
        </p>
      </div>

      <div>
        <PinSetupForm
          submitLabel="Turn on PIN unlock"
          onSuccess={onDone}
          inputStyle={inputStyle}
          labelStyle={labelStyle}
          eyeButtonStyle={eyeButtonStyle}
        />
      </div>

      <div style={{ display: 'flex', justifyContent: 'space-between' }}>
        <button
          type="button"
          disabled={busy}
          style={linkStyle}
          onClick={() => send('DISMISS_PIN_REENTRY')}
        >
          Not now
        </button>
        <button type="button" disabled={busy} style={linkStyle} onClick={() => send('REMOVE_PIN')}>
          Turn off PIN unlock
        </button>
      </div>
    </div>
  );
}
