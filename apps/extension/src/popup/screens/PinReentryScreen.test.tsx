import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import React from 'react';

vi.mock('webextension-polyfill', () => ({
  default: { runtime: { sendMessage: vi.fn() } },
}));

vi.mock('../../lib/theme.js', () => ({
  useTheme: () => ({
    theme: {
      colors: {
        primary: '#A3E635',
        background: '#FFFFFF',
        surface: '#FFF7ED',
        text: '#292524',
        textSecondary: '#78716C',
        border: '#E7E5E4',
        inputBackground: '#FAFAF9',
        error: '#EF4444',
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

import { PinReentryScreen } from './PinReentryScreen.js';

describe('PinReentryScreen', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockSendMessage.mockResolvedValue({ ok: true });
  });

  it('explains why the PIN is needed again', () => {
    render(<PinReentryScreen onDone={vi.fn()} />);
    expect(screen.getByRole('heading', { name: /re-enter your pin/i })).toBeInTheDocument();
    expect(screen.getByText(/browser closes/i)).toBeInTheDocument();
  });

  it('re-arms the PIN with SET_PIN and finishes', async () => {
    const onDone = vi.fn();
    render(<PinReentryScreen onDone={onDone} />);
    fireEvent.change(screen.getByPlaceholderText('Enter PIN'), { target: { value: '135790' } });
    fireEvent.change(screen.getByPlaceholderText('Confirm PIN'), { target: { value: '135790' } });
    fireEvent.click(screen.getByRole('button', { name: 'Turn on PIN unlock' }));
    await waitFor(() => {
      expect(mockSendMessage).toHaveBeenCalledWith({ type: 'SET_PIN', pin: '135790' });
      expect(onDone).toHaveBeenCalled();
    });
  });

  it('validates the PIN before sending it', async () => {
    const onDone = vi.fn();
    render(<PinReentryScreen onDone={onDone} />);
    fireEvent.change(screen.getByPlaceholderText('Enter PIN'), { target: { value: '4829' } });
    fireEvent.change(screen.getByPlaceholderText('Confirm PIN'), { target: { value: '4829' } });
    fireEvent.click(screen.getByRole('button', { name: 'Turn on PIN unlock' }));
    await waitFor(() => expect(screen.getByText(/6–8 digits/)).toBeInTheDocument());
    expect(mockSendMessage).not.toHaveBeenCalled();
    expect(onDone).not.toHaveBeenCalled();
  });

  it('"Not now" dismisses the prompt for this browser session', async () => {
    const onDone = vi.fn();
    render(<PinReentryScreen onDone={onDone} />);
    fireEvent.click(screen.getByRole('button', { name: 'Not now' }));
    await waitFor(() => {
      expect(mockSendMessage).toHaveBeenCalledWith({ type: 'DISMISS_PIN_REENTRY' });
      expect(onDone).toHaveBeenCalled();
    });
  });

  it('"Turn off PIN unlock" removes the PIN preference', async () => {
    const onDone = vi.fn();
    render(<PinReentryScreen onDone={onDone} />);
    fireEvent.click(screen.getByRole('button', { name: 'Turn off PIN unlock' }));
    await waitFor(() => {
      expect(mockSendMessage).toHaveBeenCalledWith({ type: 'REMOVE_PIN' });
      expect(onDone).toHaveBeenCalled();
    });
  });
});
