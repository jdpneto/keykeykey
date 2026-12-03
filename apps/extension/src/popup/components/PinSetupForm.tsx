import React, { useState } from 'react';
import { validatePin } from '@keykeykey/core/pin';
import { useTheme } from '../../lib/theme.js';
import { sendMessage } from '../hooks/useMessage.js';
import { EyeIcon, EyeOffIcon } from './icons/index.js';

interface PinSetupFormProps {
  /** Label of the button that sends SET_PIN. */
  submitLabel: string;
  /** Called after the background armed the new PIN. */
  onSuccess: () => void;
  /** When set, a Cancel button is shown. */
  onCancel?: () => void;
  inputStyle: React.CSSProperties;
  labelStyle: React.CSSProperties;
  eyeButtonStyle: React.CSSProperties;
}

/** New PIN + confirmation fields. Validates with the core new-PIN rules (6–8 digits). */
export function PinSetupForm({
  submitLabel,
  onSuccess,
  onCancel,
  inputStyle,
  labelStyle,
  eyeButtonStyle,
}: PinSetupFormProps) {
  const { theme } = useTheme();
  const [pinEntry, setPinEntry] = useState('');
  const [pinConfirm, setPinConfirm] = useState('');
  const [pinError, setPinError] = useState('');
  const [showPin, setShowPin] = useState(false);
  const [showPinConfirm, setShowPinConfirm] = useState(false);
  const [saving, setSaving] = useState(false);

  const handleSubmit = async () => {
    setPinError('');
    const validation = validatePin(pinEntry);
    if (!validation.valid) {
      setPinError(`${validation.error ?? 'Invalid PIN'}.`);
      return;
    }
    if (pinEntry !== pinConfirm) {
      setPinError('PINs do not match.');
      return;
    }
    setSaving(true);
    try {
      const result = (await sendMessage<{ ok?: boolean; error?: string }>({
        type: 'SET_PIN',
        pin: pinEntry,
      })) as { ok?: boolean; error?: string };
      if (result?.error) {
        setPinError(result.error);
        return;
      }
      setPinEntry('');
      setPinConfirm('');
      onSuccess();
    } catch {
      setPinError('Failed to set PIN.');
    } finally {
      setSaving(false);
    }
  };

  return (
    <>
      <div style={{ marginBottom: theme.spacing.sm }}>
        <label style={labelStyle}>New PIN</label>
        <div style={{ display: 'flex', gap: 4, alignItems: 'center' }}>
          <input
            type={showPin ? 'text' : 'password'}
            value={pinEntry}
            onChange={(e) => setPinEntry(e.target.value)}
            placeholder="Enter PIN"
            inputMode="numeric"
            maxLength={8}
            style={{ ...inputStyle, flex: 1 }}
          />
          <button
            onClick={() => setShowPin(!showPin)}
            style={eyeButtonStyle}
            aria-label={showPin ? 'Hide PIN' : 'Show PIN'}
            type="button"
          >
            {showPin ? <EyeOffIcon size={16} /> : <EyeIcon size={16} />}
          </button>
        </div>
      </div>
      <div style={{ marginBottom: theme.spacing.sm }}>
        <label style={labelStyle}>Confirm PIN</label>
        <div style={{ display: 'flex', gap: 4, alignItems: 'center' }}>
          <input
            type={showPinConfirm ? 'text' : 'password'}
            value={pinConfirm}
            onChange={(e) => setPinConfirm(e.target.value)}
            placeholder="Confirm PIN"
            inputMode="numeric"
            maxLength={8}
            style={{ ...inputStyle, flex: 1 }}
          />
          <button
            onClick={() => setShowPinConfirm(!showPinConfirm)}
            style={eyeButtonStyle}
            aria-label={showPinConfirm ? 'Hide PIN' : 'Show PIN'}
            type="button"
          >
            {showPinConfirm ? <EyeOffIcon size={16} /> : <EyeIcon size={16} />}
          </button>
        </div>
      </div>
      {pinError && (
        <div
          style={{
            color: theme.colors.error,
            fontSize: theme.typography.sizes.xs,
            marginBottom: theme.spacing.sm,
          }}
        >
          {pinError}
        </div>
      )}
      <div style={{ display: 'flex', gap: theme.spacing.sm }}>
        {onCancel && (
          <button
            type="button"
            onClick={onCancel}
            style={{
              flex: 1,
              padding: `${theme.spacing.xs}px`,
              background: 'none',
              border: `1px solid ${theme.colors.border}`,
              borderRadius: theme.radii.md,
              color: theme.colors.text,
              cursor: 'pointer',
              fontSize: theme.typography.sizes.sm,
            }}
          >
            Cancel
          </button>
        )}
        <button
          type="button"
          onClick={handleSubmit}
          disabled={saving}
          style={{
            flex: 1,
            padding: `${theme.spacing.xs}px`,
            background: theme.colors.primary,
            border: 'none',
            borderRadius: theme.radii.md,
            color: '#000',
            cursor: saving ? 'not-allowed' : 'pointer',
            fontSize: theme.typography.sizes.sm,
            fontWeight: theme.typography.weights.semibold,
            opacity: saving ? 0.7 : 1,
          }}
        >
          {submitLabel}
        </button>
      </div>
    </>
  );
}
