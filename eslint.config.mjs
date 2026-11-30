import { defineConfig, globalIgnores } from 'eslint/config';
import js from '@eslint/js';
import tseslint from 'typescript-eslint';
import react from 'eslint-plugin-react';
import reactHooks from 'eslint-plugin-react-hooks';
import jsxA11y from 'eslint-plugin-jsx-a11y';
import globals from 'globals';

// Replaces eslint-config-next (core-web-vitals + typescript) with the same
// underlying plugins minus @next/eslint-plugin-next, whose pinned
// fast-glob@3.3.1 pulled 41 extra packages including braces@3.0.3.
const eslintConfig = defineConfig([
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    files: ['**/*.{js,jsx,mjs,cjs,ts,tsx,mts}'],
    plugins: { react, 'react-hooks': reactHooks, 'jsx-a11y': jsxA11y },
    languageOptions: {
      globals: { ...globals.browser, ...globals.node },
      parserOptions: { ecmaFeatures: { jsx: true } },
    },
    settings: { react: { version: 'detect' } },
    rules: {
      ...react.configs.flat.recommended.rules,
      ...react.configs.flat['jsx-runtime'].rules,
      ...reactHooks.configs.recommended.rules,
      // Same jsx-a11y subset eslint-config-next enabled, raised to errors.
      'jsx-a11y/alt-text': ['error', { elements: ['img'], img: ['Image'] }],
      'jsx-a11y/aria-props': 'error',
      'jsx-a11y/aria-proptypes': 'error',
      'jsx-a11y/aria-unsupported-elements': 'error',
      'jsx-a11y/role-has-required-aria-props': 'error',
      'jsx-a11y/role-supports-aria-props': 'error',
      'react/prop-types': 'off',
      'no-undef': 'off',
    },
  },
  globalIgnores([
    '.next/**', '.vinext/**', 'out/**', 'build/**', 'dist/**', 'coverage/**', 'next-env.d.ts',
    '.ai4figure-runtime/**', '.wrangler/**', '.vercel/**', 'outputs/**', 'work/**',
  ]),
]);

export default eslintConfig;
