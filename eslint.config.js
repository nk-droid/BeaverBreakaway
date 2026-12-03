import js from '@eslint/js';
import { defineConfig } from 'eslint/config';
import globals from 'globals';
import tseslint from 'typescript-eslint';

const scope = (dir, project, scopeGlobals, extraRules = {}) => ({
  extends: [js.configs.recommended, ...tseslint.configs.recommended],
  files: [`${dir}/**/*.ts`],
  languageOptions: {
    ecmaVersion: 2023,
    globals: scopeGlobals,
    parserOptions: { project: [project], tsconfigRootDir: import.meta.dirname },
  },
  rules: {
    '@typescript-eslint/no-floating-promises': [
      'error',
      {
        allowForKnownSafeCalls: [
          { from: 'package', name: ['describe', 'it', 'test'], package: 'node:test' },
        ],
      },
    ],
    '@typescript-eslint/no-unused-vars': 'off',
    'no-unused-vars': 'off',
    ...extraRules,
  },
});

/** The shared engine and contracts must stay pure: no platform, DOM, network or clock. */
const purity = {
  'no-restricted-imports': [
    'error',
    {
      patterns: [
        { group: ['phaser', 'phaser/*'], message: 'Shared code must not import Phaser.' },
        { group: ['@devvit/*', 'devvit'], message: 'Shared code must not import the Devvit SDK.' },
        { group: ['node:*', 'hono', 'hono/*'], message: 'Shared code must not import Node or server modules.' },
        { group: ['**/client/**', '**/server/**'], message: 'Shared code must not import client or server code.' },
      ],
    },
  ],
  'no-restricted-globals': [
    'error',
    { name: 'Date', message: 'Shared code receives time as an argument.' },
    { name: 'performance', message: 'Shared code must not read clocks.' },
    { name: 'fetch', message: 'Shared code must not use the network.' },
    { name: 'setTimeout', message: 'Shared code must not schedule work.' },
  ],
  'no-restricted-properties': [
    'error',
    { object: 'Math', property: 'random', message: 'Use the seeded generator.' },
  ],
};

export default defineConfig([
  { ignores: ['**/node_modules/**', '**/dist/**'] },
  scope('src/shared', './src/shared/tsconfig.json', {}, purity),
  scope('src/server', './src/server/tsconfig.json', globals.node),
  scope('src/client', './src/client/tsconfig.json', globals.browser),
  scope('scripts', './scripts/tsconfig.json', globals.node),
  scope('tests', './tests/tsconfig.json', { ...globals.node, ...globals.browser }),
]);
