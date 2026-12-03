import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import React from 'react';

const mockEnablePin = vi.fn();
const mockDismiss = vi.fn();

vi.mock('../../lib/vault-context', () => ({
  useVault: () => ({
    biometricAvailable: false,
    enableBiometric: vi.fn(),
    enablePin: mockEnablePin,
    pinConfigured: false,
    dismissQuickUnlockPrompt: mockDismiss,
  }),
}));

vi.mock('../../lib/theme', () => ({
  useTheme: () => ({
    theme: {
      colors: {
        primary: '#A3E635',
        primaryMuted: '#A3E63520',
        background: '#FFF8F0',
        surface: '#FFFFFF',
        surfaceAlt: '#F5F0EB',
        text: '#1A1A1A',
        textSecondary: '#6B7280',
        border: '#E5E0DB',
        inputBackground: '#FFFFFF',
        error: '#EF4444',
        errorLight: '#FEE2E2',
        success: '#22C55E',
        successLight: '#DCFCE7',
        warning: '#F59E0B',
        warningLight: '#FEF3C7',
        danger: '#EF4444',
      },
      spacing: { xs: 4, sm: 8, md: 16, lg: 24, xl: 32 },
      radii: { sm: 6, md: 10, lg: 16, full: 9999 },
      typography: {
        sizes: { xs: 12, sm: 14, md: 16, lg: 18, xl: 24, '2xl': 32 },
        weights: { regular: '400', medium: '500', semibold: '600', bold: '700' },
      },
    },
    mode: 'light',
    setMode: vi.fn(),
    isDark: false,
  }),
}));

// validatePin is deliberately NOT mocked: these tests pin the real rule.
import { QuickUnlockPrompt } from '../QuickUnlockPrompt';

function submitPin(pin: string, confirm = pin) {
  render(<QuickUnlockPrompt />);
  fireEvent.click(screen.getByText('Set up PIN'));
  fireEvent.change(screen.getByPlaceholderText('Enter PIN'), { target: { value: pin } });
  fireEvent.change(screen.getByPlaceholderText('Confirm PIN'), { target: { value: confirm } });
  fireEvent.click(screen.getByText('Save PIN'));
}

describe('QuickUnlockPrompt PIN setup', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('asks for a 6–8 digit PIN', () => {
    render(<QuickUnlockPrompt />);
    expect(screen.getByText(/6–8 digit PIN/)).toBeInTheDocument();
  });

  it('rejects a new 4-digit PIN', async () => {
    submitPin('1357');
    expect(await screen.findByText('PIN must be 6–8 digits')).toBeInTheDocument();
    expect(mockEnablePin).not.toHaveBeenCalled();
  });

  it('rejects a 9-digit PIN', async () => {
    submitPin('135792468');
    expect(await screen.findByText('PIN must be 6–8 digits')).toBeInTheDocument();
    expect(mockEnablePin).not.toHaveBeenCalled();
  });

  it('enables a valid 6-digit PIN', async () => {
    mockEnablePin.mockResolvedValue(undefined);
    mockDismiss.mockResolvedValue(undefined);
    submitPin('482917');
    await waitFor(() => expect(mockEnablePin).toHaveBeenCalledWith('482917'));
  });
});
