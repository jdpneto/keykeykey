import React, { useState } from 'react';
import { useTheme } from '../../../lib/theme.js';
import { sendMessage } from '../../hooks/useMessage.js';
import { PinSetupForm } from '../../components/PinSetupForm.js';

interface PinSettingsProps {
  /** A PIN is armed for this browser session. */
  hasPIN: boolean;
  /** PIN unlock is on, but the PIN was cleared (browser restart or lockout). */
  pinNeedsReentry: boolean;
  onPinChanged: (hasPIN: boolean) => void;
  onError: (error: string) => void;
  inputStyle: React.CSSProperties;
  labelStyle: React.CSSProperties;
  eyeButtonStyle: React.CSSProperties;
  sectionStyle: React.CSSProperties;
  sectionHeaderStyle: React.CSSProperties;
}

export function PinSettings({
  hasPIN,
  pinNeedsReentry,
  onPinChanged,
  onError,
  inputStyle,
  labelStyle,
  eyeButtonStyle,
  sectionStyle,
  sectionHeaderStyle,
}: PinSettingsProps) {
  const { theme } = useTheme();
  const [showPinForm, setShowPinForm] = useState(false);

  const handleRemovePin = async () => {
    try {
      await sendMessage({ type: 'REMOVE_PIN' });
      onPinChanged(false);
    } catch {
      onError('Failed to remove PIN.');
    }
  };

  const hintStyle: React.CSSProperties = {
    fontSize: theme.typography.sizes.xs,
    color: theme.colors.textSecondary,
    marginBottom: theme.spacing.sm,
  };

  const openLabel = hasPIN ? 'Change PIN' : pinNeedsReentry ? 'Re-enter PIN' : 'Set PIN';

  return (
    <>
      <div style={sectionHeaderStyle}>Security</div>
      <div style={sectionStyle}>
        <div style={hintStyle}>
          {pinNeedsReentry && !hasPIN
            ? 'Your PIN was cleared when the browser closed. Re-enter it to use PIN unlock again.'
            : 'Use a 6–8 digit PIN. It stays in memory only, so PIN unlock lasts until you close the browser.'}
        </div>
        {showPinForm ? (
          <PinSetupForm
            submitLabel="Set PIN"
            onSuccess={() => {
              setShowPinForm(false);
              onPinChanged(true);
            }}
            onCancel={() => setShowPinForm(false)}
            inputStyle={inputStyle}
            labelStyle={labelStyle}
            eyeButtonStyle={eyeButtonStyle}
          />
        ) : (
          <div style={{ display: 'flex', gap: theme.spacing.sm }}>
            <button
              onClick={() => setShowPinForm(true)}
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
              {openLabel}
            </button>
            {(hasPIN || pinNeedsReentry) && (
              <button
                onClick={handleRemovePin}
                style={{
                  flex: 1,
                  padding: `${theme.spacing.xs}px`,
                  background: 'none',
                  border: `1px solid ${theme.colors.danger}`,
                  borderRadius: theme.radii.md,
                  color: theme.colors.danger,
                  cursor: 'pointer',
                  fontSize: theme.typography.sizes.sm,
                }}
              >
                Remove PIN
              </button>
            )}
          </div>
        )}
      </div>
    </>
  );
}
