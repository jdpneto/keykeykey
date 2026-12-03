import React from 'react';
import { render, fireEvent, waitFor, within } from '@testing-library/react-native';
import { ActionSheetIOS, Alert, Platform } from 'react-native';
import SettingsScreen from '../../app/(tabs)/settings';

type MockOrientationPreference = 'system' | 'portrait' | 'landscape' | 'current';

jest.mock('react-native', () => {
  const RN = jest.requireActual('react-native');
  const React = require('react');
  RN.useColorScheme = jest.fn(() => 'light');
  // Modal doesn't render through the portal in Jest; render children inline when visible.
  RN.Modal = ({ children, visible }: { children?: React.ReactNode; visible?: boolean }) =>
    visible ? React.createElement(RN.View, null, children) : null;
  RN.ActionSheetIOS = {
    ...RN.ActionSheetIOS,
    showActionSheetWithOptions: jest.fn(),
  };
  return RN;
});

jest.mock('@expo/vector-icons', () => ({ Ionicons: 'Ionicons' }));

const mockReplace = jest.fn();
jest.mock('expo-router', () => ({
  useRouter: () => ({ replace: mockReplace }),
}));

const mockLock = jest.fn();
const mockEnableBiometric = jest.fn().mockResolvedValue(undefined);
const mockDisableBiometric = jest.fn().mockResolvedValue(undefined);
const mockEnablePin = jest.fn().mockResolvedValue(undefined);
const mockDisablePin = jest.fn().mockResolvedValue(undefined);

const mockResetVault = jest.fn().mockResolvedValue(undefined);

const mockVaultState = {
  lock: mockLock,
  biometricAvailable: false,
  biometricEnabled: false,
  pinConfigured: false,
  enableBiometric: mockEnableBiometric,
  disableBiometric: mockDisableBiometric,
  enablePin: mockEnablePin,
  disablePin: mockDisablePin,
  resetVault: mockResetVault,
  syncConfig: null,
  autoLockMinutes: 5,
  setAutoLockMinutes: jest.fn(),
  onActivity: jest.fn(),
};

jest.mock('../../lib/vault-context', () => ({
  useVault: () => mockVaultState,
}));

// Mirrors the core new-PIN length rule (6–8 digits).
jest.mock('@keykeykey/core/pin', () => ({
  validatePin: (pin: string) => {
    if (!/^\d{6,8}$/.test(pin)) return { valid: false, error: 'PIN must be 6–8 digits' };
    return { valid: true };
  },
}));

import { mockThemeValue } from '../helpers/mock-theme';

jest.mock('@/lib/theme-provider', () => ({
  useTheme: () => mockThemeValue,
}));

let mockOrientationPreference: MockOrientationPreference = 'portrait';
const mockSetOrientationPreference = jest.fn();

jest.mock('@/lib/orientation-preference', () => ({
  ORIENTATION_LABELS: {
    system: 'System',
    portrait: 'Portrait',
    landscape: 'Landscape',
    current: 'Lock current',
  },
  useOrientationPreference: () => ({
    preference: mockOrientationPreference,
    setPreference: mockSetOrientationPreference,
  }),
}));

jest.mock('@keykeykey/ui', () => ({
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
    primaryDark: '#A3E635',
    primaryMutedDark: '#365314',
    backgroundDark: '#000000',
    surfaceDark: '#052E16',
    surfaceAltDark: '#064E3B',
    textDark: '#F0FDF4',
    textSecondaryDark: '#86EFAC',
    borderDark: '#14532D',
    inputBackgroundDark: '#022C22',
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
}));

jest.mock('react-native-safe-area-context', () => ({
  SafeAreaView: ({ children }: { children?: React.ReactNode }) => children,
}));

const realOS = Platform.OS;

function setPlatformOS(os: typeof Platform.OS) {
  Object.defineProperty(Platform, 'OS', { configurable: true, value: os });
}

describe('SettingsScreen', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    setPlatformOS(realOS);
    mockVaultState.biometricAvailable = false;
    mockVaultState.biometricEnabled = false;
    mockVaultState.pinConfigured = false;
    mockOrientationPreference = 'portrait';
    mockSetOrientationPreference.mockReset();
    mockSetOrientationPreference.mockImplementation(async (next: MockOrientationPreference) => {
      mockOrientationPreference = next;
    });
  });

  it('renders settings title', async () => {
    const { getByText } = await render(<SettingsScreen />);
    expect(getByText('Settings')).toBeTruthy();
  });

  it('shows security section', async () => {
    const { getByText } = await render(<SettingsScreen />);
    expect(getByText('SECURITY')).toBeTruthy();
    expect(getByText('Lock Vault Now')).toBeTruthy();
    expect(getByText('Auto-Lock Timeout')).toBeTruthy();
  });

  it('shows biometric row when hardware is available even if user has not enabled it', async () => {
    mockVaultState.biometricAvailable = true;
    mockVaultState.biometricEnabled = false;
    const { getByText, getByTestId } = await render(<SettingsScreen />);
    expect(getByText('Biometric Unlock')).toBeTruthy();
    expect(getByTestId('biometric-unlock-switch').props.value).toBe(false);
  });

  it('shows biometric row with switch on when user has enabled biometric unlock', async () => {
    mockVaultState.biometricAvailable = true;
    mockVaultState.biometricEnabled = true;
    const { getByTestId } = await render(<SettingsScreen />);
    expect(getByTestId('biometric-unlock-switch').props.value).toBe(true);
  });

  it('hides biometric row when device has no biometric hardware', async () => {
    mockVaultState.biometricAvailable = false;
    mockVaultState.biometricEnabled = false;
    const { queryByText } = await render(<SettingsScreen />);
    expect(queryByText('Biometric Unlock')).toBeNull();
  });

  it('shows PIN Unlock row', async () => {
    const { getByText } = await render(<SettingsScreen />);
    expect(getByText('PIN Unlock')).toBeTruthy();
  });

  it('shows sync section', async () => {
    const { getByText } = await render(<SettingsScreen />);
    expect(getByText('SYNC')).toBeTruthy();
    expect(getByText('Cloud Sync')).toBeTruthy();
  });

  it('shows orientation row in appearance settings with the current label', async () => {
    mockOrientationPreference = 'current';

    const { getByTestId, getByText } = await render(<SettingsScreen />);

    expect(getByText('APPEARANCE')).toBeTruthy();
    expect(getByText('Theme')).toBeTruthy();

    const row = getByTestId('settings-orientation');
    expect(within(row).getByText('Orientation')).toBeTruthy();
    expect(within(row).getByText('Lock current')).toBeTruthy();
  });

  it('opens an Android orientation modal with all options and persists Landscape', async () => {
    setPlatformOS('android');
    const alertSpy = jest.spyOn(Alert, 'alert').mockImplementation(() => {});
    const { getByTestId, queryByTestId } = await render(<SettingsScreen />);

    await fireEvent.press(getByTestId('settings-orientation'));

    expect(alertSpy).not.toHaveBeenCalledWith(
      'Orientation',
      'Choose how KeyKeyKey should handle screen orientation.',
      expect.any(Array),
    );

    const modal = getByTestId('settings-orientation-modal');
    expect(
      within(modal).getByText('Choose how KeyKeyKey should handle screen orientation.'),
    ).toBeTruthy();
    expect(getByTestId('settings-orientation-option-system')).toBeTruthy();
    expect(getByTestId('settings-orientation-option-portrait')).toBeTruthy();
    expect(getByTestId('settings-orientation-option-landscape')).toBeTruthy();
    expect(getByTestId('settings-orientation-option-current')).toBeTruthy();

    await fireEvent.press(getByTestId('settings-orientation-option-landscape'));

    await waitFor(() => {
      expect(mockSetOrientationPreference).toHaveBeenCalledWith('landscape');
      expect(queryByTestId('settings-orientation-modal')).toBeNull();
    });
  });

  it('persists Lock current from the Android orientation modal', async () => {
    setPlatformOS('android');
    const { getByTestId } = await render(<SettingsScreen />);

    await fireEvent.press(getByTestId('settings-orientation'));
    await fireEvent.press(getByTestId('settings-orientation-option-current'));

    await waitFor(() => {
      expect(mockSetOrientationPreference).toHaveBeenCalledWith('current');
    });
  });

  it('persists the selected iOS orientation action sheet option', async () => {
    setPlatformOS('ios');
    const actionSheetSpy = jest
      .spyOn(ActionSheetIOS, 'showActionSheetWithOptions')
      .mockImplementation((_options, callback) => {
        callback(2);
      });
    const { getByTestId } = await render(<SettingsScreen />);

    await fireEvent.press(getByTestId('settings-orientation'));

    expect(actionSheetSpy).toHaveBeenCalledWith(
      {
        options: ['System', 'Portrait', 'Landscape', 'Lock current', 'Cancel'],
        cancelButtonIndex: 4,
        title: 'Orientation',
      },
      expect.any(Function),
    );

    await waitFor(() => {
      expect(mockSetOrientationPreference).toHaveBeenCalledWith('landscape');
    });
  });

  it('shows an error alert when saving orientation preference fails', async () => {
    setPlatformOS('android');
    const alertSpy = jest.spyOn(Alert, 'alert').mockImplementation(() => {});
    mockSetOrientationPreference.mockRejectedValueOnce(new Error('storage unavailable'));
    const { getByTestId } = await render(<SettingsScreen />);

    await fireEvent.press(getByTestId('settings-orientation'));
    await fireEvent.press(getByTestId('settings-orientation-option-landscape'));

    await waitFor(() => {
      expect(alertSpy).toHaveBeenLastCalledWith('Error', 'Failed to save orientation preference.');
      expect(getByTestId('settings-orientation-modal')).toBeTruthy();
    });
  });

  it('shows about section with version', async () => {
    const { getByText } = await render(<SettingsScreen />);
    expect(getByText('ABOUT')).toBeTruthy();
    expect(getByText('Version')).toBeTruthy();
    expect(getByText('0.0.1')).toBeTruthy();
  });

  it('shows confirmation alert before locking', async () => {
    const alertSpy = jest.spyOn(Alert, 'alert');
    const { getByText } = await render(<SettingsScreen />);

    await fireEvent.press(getByText('Lock Vault Now'));
    expect(alertSpy).toHaveBeenCalledWith(
      'Lock Vault',
      'Are you sure you want to lock the vault?',
      expect.arrayContaining([
        expect.objectContaining({ text: 'Cancel' }),
        expect.objectContaining({ text: 'Lock' }),
      ]),
    );
  });

  it('opens PIN setup modal when PIN switch is toggled on', async () => {
    const { getByTestId, getByText } = await render(<SettingsScreen />);
    await fireEvent(getByTestId('pin-unlock-switch'), 'valueChange', true);
    expect(getByText('Set Up PIN')).toBeTruthy();
  });

  it('calls enablePin with valid matching PINs', async () => {
    const { getByTestId, getByText, getAllByPlaceholderText } = await render(<SettingsScreen />);
    await fireEvent(getByTestId('pin-unlock-switch'), 'valueChange', true);

    const inputs = getAllByPlaceholderText(/Enter PIN|Re-enter PIN/);
    await fireEvent.changeText(inputs[0], '135790');
    await fireEvent.changeText(inputs[1], '135790');

    await fireEvent.press(getByText('Enable PIN Unlock'));

    await waitFor(() => {
      expect(mockEnablePin).toHaveBeenCalledWith('135790');
    });
  });

  it('rejects a new 4-digit PIN', async () => {
    const { getByTestId, getByText, getAllByPlaceholderText } = await render(<SettingsScreen />);
    await fireEvent(getByTestId('pin-unlock-switch'), 'valueChange', true);

    const inputs = getAllByPlaceholderText(/Enter PIN|Re-enter PIN/);
    await fireEvent.changeText(inputs[0], '1357');
    await fireEvent.changeText(inputs[1], '1357');

    await fireEvent.press(getByText('Enable PIN Unlock'));

    await waitFor(() => {
      expect(getByText('PIN must be 6–8 digits')).toBeTruthy();
    });
    expect(mockEnablePin).not.toHaveBeenCalled();
  });

  it('tells the user new PINs are 6–8 digits', async () => {
    const { getByTestId, getByText } = await render(<SettingsScreen />);
    await fireEvent(getByTestId('pin-unlock-switch'), 'valueChange', true);
    expect(getByText(/Choose a 6–8 digit PIN/)).toBeTruthy();
  });

  it('shows error when PINs do not match', async () => {
    const { getByTestId, getByText, getAllByPlaceholderText } = await render(<SettingsScreen />);
    await fireEvent(getByTestId('pin-unlock-switch'), 'valueChange', true);

    const inputs = getAllByPlaceholderText(/Enter PIN|Re-enter PIN/);
    await fireEvent.changeText(inputs[0], '135790');
    await fireEvent.changeText(inputs[1], '246813');

    await fireEvent.press(getByText('Enable PIN Unlock'));

    await waitFor(() => {
      expect(getByText('PINs do not match.')).toBeTruthy();
    });
  });

  describe('reset vault', () => {
    it('should show DANGER ZONE section', async () => {
      const { getByText } = await render(<SettingsScreen />);
      expect(getByText('DANGER ZONE')).toBeTruthy();
    });

    it('should show reset confirmation modal when Reset Vault is pressed', async () => {
      const { getByText } = await render(<SettingsScreen />);
      await fireEvent.press(getByText('Reset Vault'));
      expect(getByText(/permanently delete/i)).toBeTruthy();
    });

    it('should call resetVault when confirmed in modal', async () => {
      const { getByText, getAllByText } = await render(<SettingsScreen />);
      await fireEvent.press(getByText('Reset Vault'));
      // There may be multiple "Reset Vault" texts — the button in the modal
      const confirmButtons = getAllByText('Reset Vault');
      await fireEvent.press(confirmButtons[confirmButtons.length - 1]); // last one is the confirm button
      await waitFor(() => {
        expect(mockResetVault).toHaveBeenCalled();
      });
    });
  });

  // Audit finding L15: keychain debug tools (layout dump + probe item
  // writes) must not ship in release builds.
  describe('iOS keychain debug rows', () => {
    const globalWithDev = globalThis as unknown as { __DEV__: boolean };
    const realDev = globalWithDev.__DEV__;
    afterEach(() => {
      globalWithDev.__DEV__ = realDev;
    });

    it('are hidden in release builds', async () => {
      setPlatformOS('ios');
      globalWithDev.__DEV__ = false;
      const { queryByText } = await render(<SettingsScreen />);
      expect(queryByText('Keychain Diagnostic')).toBeNull();
      expect(queryByText('SecureStore Probe')).toBeNull();
    });

    it('are available in development builds', async () => {
      setPlatformOS('ios');
      globalWithDev.__DEV__ = true;
      const { getByText } = await render(<SettingsScreen />);
      expect(getByText('Keychain Diagnostic')).toBeTruthy();
      expect(getByText('SecureStore Probe')).toBeTruthy();
    });
  });
});
