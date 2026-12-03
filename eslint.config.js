import js from '@eslint/js';
import tseslint from 'typescript-eslint';

export default tseslint.config(
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    rules: {
      '@typescript-eslint/no-unused-vars': [
        'error',
        { argsIgnorePattern: '^_', varsIgnorePattern: '^_' },
      ],
    },
  },
  {
    ignores: [
      '**/dist/**',
      '**/dist-chrome/**',
      '**/dist-firefox/**',
      '**/build/**',
      '**/coverage/**',
      '**/node_modules/**',
      'apps/desktop/src-tauri/**',
    ],
  },
  {
    files: ['apps/extension/src/**/*.ts', 'apps/extension/src/**/*.tsx'],
    rules: {
      'no-restricted-globals': [
        'error',
        {
          name: 'chrome',
          message:
            'Use the `browser` namespace from webextension-polyfill instead. chrome.* references break Firefox.',
        },
      ],
    },
  },
  {
    // Mobile build-time / entry JavaScript is CommonJS by necessity: Expo loads
    // config plugins, app.config.js and expo-target.config.js with require(),
    // Metro loads metro.config.js the same way, scripts/post-prebuild-ios.js runs
    // under plain Node, and index.js must require() the crypto polyfill before
    // expo-router/entry (ES imports would be hoisted above the polyfill).
    files: [
      'apps/mobile/*.js',
      'apps/mobile/plugins/**/*.js',
      'apps/mobile/scripts/**/*.js',
      'apps/mobile/targets/**/*.js',
    ],
    languageOptions: {
      sourceType: 'commonjs',
      globals: {
        require: 'readonly',
        module: 'writable',
        __dirname: 'readonly',
        process: 'readonly',
        console: 'readonly',
      },
    },
    rules: {
      '@typescript-eslint/no-require-imports': 'off',
    },
  },
  {
    // jest.mock() factories are hoisted above every import, so they cannot
    // reference imported bindings and must require() what they need inside the
    // factory (e.g. React / react-native to build stub components). A few
    // suites also require() a module after their mock state is initialized
    // (module-load side effects) or require() node:fs / node:path (the React
    // Native tsconfig has no @types/node). Scoped to the mobile Jest tests only;
    // everything else in them is linted as usual.
    files: ['apps/mobile/__tests__/**/*.ts', 'apps/mobile/__tests__/**/*.tsx'],
    rules: {
      '@typescript-eslint/no-require-imports': 'off',
    },
  },
  {
    files: ['apps/desktop/src/**/*.ts', 'apps/desktop/src/**/*.tsx'],
    ignores: ['apps/desktop/src/**/__tests__/**'],
    rules: {
      // The Tauri webview shows nothing for these and confirm() returns true.
      'no-restricted-properties': [
        'error',
        ...['confirm', 'alert', 'prompt'].map((property) => ({
          object: 'window',
          property,
          message: 'Use confirmAction/showError from lib/native-dialog instead.',
        })),
      ],
      'no-restricted-globals': [
        'error',
        ...['confirm', 'alert', 'prompt'].map((name) => ({
          name,
          message: 'Use confirmAction/showError from lib/native-dialog instead.',
        })),
      ],
    },
  },
);
