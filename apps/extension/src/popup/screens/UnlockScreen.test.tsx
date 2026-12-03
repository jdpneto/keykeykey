import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import React from 'react';

// --- Browser mock ---
vi.mock('webextension-polyfill', () => ({
  default: { runtime: { sendMessage: vi.fn() } },
}));

// --- Theme mock ---
vi.mock('../../lib/theme.js', () => ({
  useTheme: () => ({
    theme: {
      colors: {
        primary: '#A3E635',
        primaryMuted: '#D9F99D',
        background: '#FFFFFF',
        surface: '#FFF7ED',
        surfaceAlt: '#FFEDD5',
        text: '#292524',
        textSecondary: '#78716C',
        border: '#E7E5E4',
        inputBackground: '#FAFAF9',
        error: '#EF4444',
        errorLight: '#FEE2E2',
        success: '#22C55E',
        successLight: '#DCFCE7',
        warning: '#F59E0B',
        warningLight: '#FEF3C7',
        danger: '#DC2626',
      },
      spacing: { xs: 4, sm: 8, md: 16, lg: 24, xl: 32, '2xl': 48 },
      radii: { sm: 6, md: 12, lg: 16, xl: 24, full: 9999 },
      typography: {
        sizes: { xs: 12, sm: 14, md: 16, lg: 18, xl: 22, '2xl': 28, '3xl': 34 },
        weights: { regular: '400', medium: '500', semibold: '600', bold: '700' },
      },
    },
    mode: 'light',
    setMode: vi.fn(),
    isDark: false,
  }),
}));

const mockSendMessage = vi.fn();

vi.mock('../hooks/useMessage.js', () => ({
  sendMessage: (...args: unknown[]) => mockSendMessage(...args),
}));

import { UnlockScreen } from './UnlockScreen.js';

function renderUnlock(hasPIN = false, onUnlock = vi.fn()) {
  return render(<UnlockScreen hasPIN={hasPIN} onUnlock={onUnlock} />);
}

describe('UnlockScreen', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('renders the unlock form with password input', () => {
    renderUnlock();
    expect(screen.getByText('Unlock Vault')).toBeInTheDocument();
    expect(screen.getByPlaceholderText('Master password')).toBeInTheDocument();
  });

  it('sends UNLOCK message with password on submit', async () => {
    const onUnlock = vi.fn();
    mockSendMessage.mockResolvedValue({ ok: true });

    renderUnlock(false, onUnlock);

    fireEvent.change(screen.getByPlaceholderText('Master password'), {
      target: { value: 'mypassword' },
    });
    fireEvent.click(screen.getByRole('button', { name: /unlock/i }));

    await waitFor(() => {
      expect(mockSendMessage).toHaveBeenCalledWith({
        type: 'UNLOCK',
        password: 'mypassword',
      });
    });
  });

  it('calls onUnlock on successful unlock', async () => {
    const onUnlock = vi.fn();
    mockSendMessage.mockResolvedValue({ ok: true });

    renderUnlock(false, onUnlock);

    fireEvent.change(screen.getByPlaceholderText('Master password'), {
      target: { value: 'mypassword' },
    });
    fireEvent.click(screen.getByRole('button', { name: /unlock/i }));

    await waitFor(() => {
      expect(onUnlock).toHaveBeenCalled();
    });
  });

  it('shows error message on failed unlock', async () => {
    const onUnlock = vi.fn();
    mockSendMessage.mockResolvedValue({ error: 'Invalid password' });

    renderUnlock(false, onUnlock);

    fireEvent.change(screen.getByPlaceholderText('Master password'), {
      target: { value: 'wrongpassword' },
    });
    fireEvent.click(screen.getByRole('button', { name: /unlock/i }));

    await waitFor(() => {
      expect(screen.getByText('Invalid password')).toBeInTheDocument();
    });
    expect(onUnlock).not.toHaveBeenCalled();
  });

  it('shows toggle link when hasPIN is true', () => {
    renderUnlock(true);
    expect(screen.getByText('Use PIN instead')).toBeInTheDocument();
  });

  it('shows PinPad when hasPIN is true and toggle is clicked', async () => {
    renderUnlock(true);

    fireEvent.click(screen.getByText('Use PIN instead'));

    await waitFor(() => {
      // PinPad renders digit buttons 1-9 and 0
      expect(screen.getByRole('button', { name: '1' })).toBeInTheDocument();
      expect(screen.getByRole('button', { name: '0' })).toBeInTheDocument();
    });
  });

  it('sends UNLOCK_PIN message when PIN is submitted via PinPad', async () => {
    const onUnlock = vi.fn();
    mockSendMessage.mockResolvedValue({ ok: true });

    renderUnlock(true, onUnlock);

    // Switch to PIN mode
    fireEvent.click(screen.getByText('Use PIN instead'));

    // Enter 6-digit PIN
    await waitFor(() => screen.getByRole('button', { name: '1' }));
    for (const digit of ['1', '2', '3', '4', '5', '6']) {
      fireEvent.click(screen.getByRole('button', { name: digit }));
    }

    await waitFor(() => {
      expect(mockSendMessage).toHaveBeenCalledWith({
        type: 'UNLOCK_PIN',
        pin: '123456',
      });
    });
  });

  it('submits on the last digit of an 8-digit PIN', async () => {
    mockSendMessage.mockResolvedValue({ success: true });
    render(<UnlockScreen hasPIN pinLength={8} onUnlock={vi.fn()} />);
    fireEvent.click(screen.getByText('Use PIN instead'));
    await waitFor(() => screen.getByRole('button', { name: '1' }));
    for (const digit of ['4', '8', '2', '9', '1', '7']) {
      fireEvent.click(screen.getByRole('button', { name: digit }));
    }
    expect(mockSendMessage).not.toHaveBeenCalled();
    for (const digit of ['3', '5']) {
      fireEvent.click(screen.getByRole('button', { name: digit }));
    }
    await waitFor(() => {
      expect(mockSendMessage).toHaveBeenCalledWith({ type: 'UNLOCK_PIN', pin: '48291735' });
    });
  });

  async function enterPin(pin: string) {
    for (const digit of pin) {
      fireEvent.click(screen.getByRole('button', { name: digit }));
    }
  }

  it('a wrong PIN clears the pad so the correct PIN can be entered next', async () => {
    const onUnlock = vi.fn();
    mockSendMessage
      .mockResolvedValueOnce({ error: 'Wrong PIN. 4 attempts remaining.' })
      .mockResolvedValueOnce({ success: true });
    render(<UnlockScreen hasPIN pinLength={6} onUnlock={onUnlock} />);
    fireEvent.click(screen.getByText('Use PIN instead'));
    await waitFor(() => screen.getByRole('button', { name: '1' }));

    await enterPin('000000');
    await waitFor(() => expect(screen.getByText(/Wrong PIN/)).toBeInTheDocument());
    await enterPin('482917');

    await waitFor(() => expect(onUnlock).toHaveBeenCalled());
    expect(mockSendMessage).toHaveBeenCalledTimes(2);
    expect(mockSendMessage).toHaveBeenLastCalledWith({ type: 'UNLOCK_PIN', pin: '482917' });
  });

  it('ignores digits while a PIN is being verified', async () => {
    let resolveUnlock!: (value: unknown) => void;
    mockSendMessage.mockReturnValueOnce(new Promise((resolve) => (resolveUnlock = resolve)));
    render(<UnlockScreen hasPIN pinLength={6} onUnlock={vi.fn()} />);
    fireEvent.click(screen.getByText('Use PIN instead'));
    await waitFor(() => screen.getByRole('button', { name: '1' }));

    await enterPin('000000');
    await waitFor(() => expect(screen.getByText(/Verifying/)).toBeInTheDocument());
    // Taps during the Argon2id run must not start another UNLOCK_PIN.
    await enterPin('1111111');
    expect(mockSendMessage).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('button', { name: '1' })).toBeDisabled();

    resolveUnlock({ error: 'Wrong PIN. 4 attempts remaining.' });
    await waitFor(() => expect(screen.getByRole('button', { name: '1' })).not.toBeDisabled());
    expect(mockSendMessage).toHaveBeenCalledTimes(1);
  });

  it('never submits more digits than the PIN has', async () => {
    mockSendMessage.mockResolvedValue({ error: 'Wrong PIN. 4 attempts remaining.' });
    render(<UnlockScreen hasPIN pinLength={6} onUnlock={vi.fn()} />);
    fireEvent.click(screen.getByText('Use PIN instead'));
    await waitFor(() => screen.getByRole('button', { name: '1' }));

    await enterPin('000000');
    await waitFor(() => expect(screen.getByText(/Wrong PIN/)).toBeInTheDocument());
    await enterPin('9');

    expect(mockSendMessage).toHaveBeenCalledTimes(1);
    for (const call of mockSendMessage.mock.calls) {
      expect((call[0] as { pin: string }).pin).toHaveLength(6);
    }
  });

  it('explains that the PIN must be re-entered after a browser restart', () => {
    render(<UnlockScreen hasPIN={false} pinNeedsReentry onUnlock={vi.fn()} />);
    expect(screen.queryByText('Use PIN instead')).not.toBeInTheDocument();
    expect(screen.getByText(/re-enter your PIN/i)).toBeInTheDocument();
  });

  it('shows no PIN hint when PIN unlock is off', () => {
    renderUnlock(false);
    expect(screen.queryByText(/re-enter your PIN/i)).not.toBeInTheDocument();
  });

  it('shows toggle back to password when in PIN mode', async () => {
    renderUnlock(true);

    fireEvent.click(screen.getByText('Use PIN instead'));

    await waitFor(() => {
      expect(screen.getByText('Use master password instead')).toBeInTheDocument();
    });
  });

  describe('reset vault', () => {
    it('should show reset vault link', () => {
      renderUnlock();
      expect(screen.getByText('Forgot password? Reset vault')).toBeInTheDocument();
    });

    it('should show confirmation when reset vault is clicked', async () => {
      renderUnlock();

      fireEvent.click(screen.getByText('Forgot password? Reset vault'));

      await waitFor(() => {
        expect(
          screen.getByText(
            'This will permanently delete all vault data. This action cannot be undone.',
          ),
        ).toBeInTheDocument();
        expect(screen.getByText('Yes, Reset Vault')).toBeInTheDocument();
        expect(screen.getByText('Cancel')).toBeInTheDocument();
      });
    });

    it('should send RESET_VAULT message when confirmed', async () => {
      const onUnlock = vi.fn();
      mockSendMessage.mockResolvedValue({ ok: true });

      renderUnlock(false, onUnlock);

      fireEvent.click(screen.getByText('Forgot password? Reset vault'));

      await waitFor(() => {
        expect(screen.getByText('Yes, Reset Vault')).toBeInTheDocument();
      });

      fireEvent.click(screen.getByText('Yes, Reset Vault'));

      await waitFor(() => {
        expect(mockSendMessage).toHaveBeenCalledWith({ type: 'RESET_VAULT' });
      });
    });

    it('should hide confirmation when cancel is clicked', async () => {
      renderUnlock();

      fireEvent.click(screen.getByText('Forgot password? Reset vault'));

      await waitFor(() => {
        expect(screen.getByText('Cancel')).toBeInTheDocument();
      });

      fireEvent.click(screen.getByText('Cancel'));

      await waitFor(() => {
        expect(screen.getByText('Forgot password? Reset vault')).toBeInTheDocument();
      });
    });
  });
});
